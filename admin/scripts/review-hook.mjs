#!/usr/bin/env node
// Review before push: run by the pre-push hook the admin installs in a project's repo (src/lib/code-review), as
//   node review-hook.mjs <repo dir> <remote name> <remote url>   with git's pre-push lines on stdin.
// For each pushed branch the repo's settings select, it has Claude (`claude -p`, read-only tools, structured output)
// review what the push adds, prints the findings, writes the result for the admin to show, and stops the push when a
// finding is at or above the settings' `blockAt` (exit 1). While it works, its progress is in REVIEW_DIR/live/<id>.json
// (where it's at, the commits and files, what Claude is reading), for the admin to show as it goes; gone once the
// result is written. Anything going wrong on its side (no settings, Claude
// missing, a timeout) lets the push through with a note: a review must never be the reason work can't leave.
// With the settings' `deepsec` on, deepsec (tools/deepsec, https://deepsec.sh) scans the changed files at the pushed
// commit too, alongside Claude's review, in the same slot and time: its findings join Claude's, marked as its own.
//
// Plain Node ESM, built-ins only: it runs from git, without the admin's TS runtime. Overrides: REVIEW=skip (logged).

import { spawn, execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  branchSelected,
  deepsecFiles,
  deepsecFindings,
  deepsecRunId,
  deepsecThinking,
  describeDeepsecLine,
  describeReviewStep,
  diffStats,
  FINDINGS_SCHEMA,
  parsePushLines,
  pusherSelected,
  reviewPrompt,
  verdictFor,
  withDefaults,
} from "../src/lib/code-review/core.mjs";

const DIR = process.env.REVIEW_DIR ?? "/opt/project/.review";
const CONFIG = path.join(DIR, "config.json");
const RESULTS = path.join(DIR, "results");
const CACHE = path.join(DIR, "cache");
const SLOTS = path.join(DIR, "slots");
const LIVE = path.join(DIR, "live");
/** The steps of Claude's a review's progress keeps (the latest). */
const KEEP_STEPS = 40;
/** Reviews at once on this box: each is a Claude process, and memory is shared with everything else. */
const MAX_SLOTS = 2;
const MAX_DIFF = 300 * 1024;
const KEEP_RESULTS = 500;
// deepsec: where it's installed (the admin installs it when a project turns it on), where it keeps its findings
const DEEPSEC_DIR = process.env.DEEPSEC_DIR ?? path.resolve(import.meta.dirname, "..", "..", "tools", "deepsec");
const DEEPSEC_CLI = path.join(DEEPSEC_DIR, "node_modules", "deepsec", "dist", "cli.mjs");
const DEEPSEC_DATA = path.join(DIR, "deepsec");
/** Each file is an investigation of its own: a push's first ones only. */
const DEEPSEC_MAX_FILES = 25;
/** Its agents at once (it would take a core less than the box's). */
const DEEPSEC_CONCURRENCY = 2;

const say = (s = "") => process.stderr.write(`${s}\n`);
const git = (repo, args) =>
  new Promise((resolve, reject) =>
    execFile("git", ["-C", repo, ...args], { maxBuffer: 64 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(out))),
  );
const gitOk = (repo, args) => git(repo, args).then((o) => o.trim(), () => null);

async function readStdin() {
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

/** Where the review starts: the remote's tip, or for a new branch where it left the remote's main line. */
async function baseFor(repo, remote, push) {
  if (push.remoteSha && (await gitOk(repo, ["cat-file", "-e", `${push.remoteSha}^{commit}`])) !== null) return push.remoteSha;
  for (const ref of [`refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/main`, `refs/remotes/${remote}/master`]) {
    const mb = await gitOk(repo, ["merge-base", push.localSha, ref]);
    if (mb && mb !== push.localSha) return mb;
  }
  // (nothing to compare with: the last commit alone)
  return gitOk(repo, ["rev-parse", "--verify", "--quiet", `${push.localSha}^`]);
}

/** One of MAX_SLOTS review slots (a lock directory holding its owner's pid), waiting up to `ms` (`onWait`: once, if it has to). */
async function takeSlot(ms, onWait) {
  await fs.mkdir(SLOTS, { recursive: true });
  const until = Date.now() + ms;
  for (;;) {
    for (let i = 0; i < MAX_SLOTS; i++) {
      const slot = path.join(SLOTS, `slot-${i}`);
      try {
        await fs.mkdir(slot);
        await fs.writeFile(path.join(slot, "pid"), String(process.pid));
        return slot;
      } catch {
        // taken: free it if its owner is gone
        const pid = Number(await fs.readFile(path.join(slot, "pid"), "utf8").catch(() => "0"));
        let alive = false;
        try {
          if (pid) {
            process.kill(pid, 0);
            alive = true;
          }
        } catch {
          /* gone */
        }
        if (!alive) await fs.rm(slot, { recursive: true, force: true });
      }
    }
    if (Date.now() > until) return null;
    onWait?.();
    onWait = null;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/**
 * Claude's review of `diff`, or { error }. Its own env, cleared of the calling session's (an agent's push). Streamed, so
 * what it's doing (`onStep`: a file read, a search…) shows as it goes; the answer is the closing "result" event's.
 */
function claudeReview({ repo, prompt, diff, effort, timeoutMs, onStep }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE")));
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--json-schema", JSON.stringify(FINDINGS_SCHEMA), "--effort", effort,
    "--no-session-persistence", "--allowedTools", "Read", "Grep", "Glob", "--disallowedTools", "Bash", "Edit", "Write", "WebFetch", "WebSearch", "--", prompt];
  return new Promise((resolve) => {
    let pending = "", err = "", done = false, final = null;
    const onLine = (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.type === "assistant" && Array.isArray(msg.message?.content)) {
        for (const block of msg.message.content) {
          const step = describeReviewStep(block, repo);
          if (step) onStep?.(step);
        }
      } else if (msg.type === "result") final = msg;
    };
    const child = spawn(process.env.REVIEW_CLAUDE ?? "claude", args, { cwd: repo, env, stdio: ["pipe", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill("SIGTERM");
      resolve({ error: "timeout" });
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      pending += d;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const l of lines) if (l.trim()) onLine(l);
    });
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ error: e.code === "ENOENT" ? "claude isn't installed here" : e.message });
    });
    child.on("close", () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (pending.trim()) onLine(pending);
      const s = final?.structured_output;
      if (!final || final.is_error || !s || !Array.isArray(s.findings)) return resolve({ error: String(final?.result || err || "no answer").slice(0, 300) });
      resolve({ summary: s.summary ?? "", findings: s.findings, costUsd: final.total_cost_usd ?? null });
    });
    child.stdin.end(diff);
  });
}

/**
 * The repo at the pushed commit, for deepsec to read: the repo itself when that's what it has checked out, else a
 * throwaway worktree (`done` removes it).
 */
async function checkoutAt(repo, sha) {
  if ((await gitOk(repo, ["rev-parse", "HEAD"])) === sha) return { root: repo, done: async () => {} };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "review-deepsec-"));
  await git(repo, ["worktree", "add", "--detach", "--quiet", dir, sha]);
  return { root: dir, done: () => git(repo, ["worktree", "remove", "--force", dir]).catch(() => fs.rm(dir, { recursive: true, force: true })) };
}

/**
 * deepsec's scan of `files` (in `root`), or { error }: its findings (core's deepsecFindings) and what its run cost.
 * Claude's agent on the box's own login (tools/deepsec's config), its env cleared of the calling session's; its lines
 * are its progress (`onStep`). Past `timeoutMs` its whole process group is stopped.
 */
async function deepsecScan({ project, root, files, effort, timeoutMs, onStep }) {
  if (!(await fs.stat(DEEPSEC_CLI).catch(() => null))) return { error: "deepsec isn't installed (turning it on in the review settings installs it)" };
  const id = project.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "project";
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE")));
  env.CLAUDE_CODE_EXECUTABLE = process.env.REVIEW_CLAUDE ?? "claude";
  env.DEEPSEC_DATA_ROOT = DEEPSEC_DATA;
  const args = [DEEPSEC_CLI, "process", "--project-id", id, "--root", root, "--files-from", "-", "--agent", "claude", "--model", process.env.REVIEW_DEEPSEC_MODEL ?? "opus",
    "--thinking-level", deepsecThinking(effort), "--concurrency", String(DEEPSEC_CONCURRENCY)];
  const run = await new Promise((resolve) => {
    let out = "", pending = "", done = false;
    const child = spawn(process.execPath, args, { cwd: DEEPSEC_DIR, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const stop = (sig) => {
      try {
        process.kill(-child.pid, sig);
      } catch {
        /* gone */
      }
    };
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      stop("SIGTERM");
      setTimeout(() => stop("SIGKILL"), 3000).unref();
      resolve({ error: "timeout" });
    }, timeoutMs);
    const take = (d) => {
      out += d;
      pending += d;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const l of lines) {
        const step = describeDeepsecLine(l);
        if (step) onStep?.(step);
      }
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ error: e.message });
    });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // 0: nothing found, 1: findings; anything else went wrong
      if (code !== 0 && code !== 1) return resolve({ error: `deepsec stopped (${code}): ${out.replace(/\x1b\[[0-9;]*m/g, "").trim().split("\n").slice(-2).join(" ").slice(0, 300)}` });
      resolve({ out });
    });
    child.stdin.end(files.join("\n"));
  });
  if (run.error) return run;
  const runId = deepsecRunId(run.out);
  if (!runId) return { error: "deepsec didn't say which run it was" };
  const data = path.join(DEEPSEC_DATA, id);
  const records = await Promise.all(files.map((f) => fs.readFile(path.join(data, "files", `${f}.json`), "utf8").then(JSON.parse, () => null)));
  const meta = JSON.parse(await fs.readFile(path.join(data, "runs", `${runId}.json`), "utf8").catch(() => "{}"));
  return { findings: deepsecFindings(records, runId), costUsd: meta.stats?.totalCostUsd ?? null };
}

/**
 * A review's progress, as the admin shows it while the push waits: written whole each time it changes (a temp file
 * renamed over it), one write after another, so the last word is the last written; `end` removes it.
 */
function liveFile(live) {
  const file = path.join(LIVE, `${live.id}.json`);
  let chain = fs.mkdir(LIVE, { recursive: true }).catch(() => {});
  const write = () => {
    const text = JSON.stringify({ ...live, updatedAt: new Date().toISOString() });
    chain = chain.then(async () => {
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, text);
      await fs.rename(tmp, file);
    }).catch(() => {});
  };
  return {
    update(patch) {
      Object.assign(live, patch);
      write();
    },
    step(text) {
      live.steps = [...live.steps, { at: new Date().toISOString(), text }].slice(-KEEP_STEPS);
      write();
    },
    end: () => (chain = chain.then(() => fs.rm(file, { force: true })).catch(() => {})),
  };
}

async function saveResult(r) {
  await fs.mkdir(RESULTS, { recursive: true });
  await fs.writeFile(path.join(RESULTS, `${r.at}-${r.id}.json`), JSON.stringify(r, null, 1));
  // (the newest KEEP_RESULTS stay)
  const names = (await fs.readdir(RESULTS)).filter((n) => n.endsWith(".json")).sort();
  for (const n of names.slice(0, Math.max(0, names.length - KEEP_RESULTS))) await fs.rm(path.join(RESULTS, n), { force: true });
}

function printFindings(findings) {
  for (const f of findings) {
    say(`  [${f.severity}${f.source ? `, ${f.source}` : ""}] ${f.file}${f.line ? `:${f.line}` : ""}: ${f.title}`);
    for (const l of String(f.detail).split("\n")) say(`      ${l}`);
  }
}

async function main() {
  const [repoArg, remote = "origin"] = process.argv.slice(2);
  const repo = (await gitOk(repoArg ?? ".", ["rev-parse", "--show-toplevel"])) ?? path.resolve(repoArg ?? ".");
  const stdin = await readStdin();
  const config = JSON.parse(await fs.readFile(CONFIG, "utf8").catch(() => "{}"));
  // (settings are per repo; a linked worktree shares its main repo's)
  const common = await gitOk(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const mainRepo = common ? path.dirname(common) : repo;
  const entry = config.repos?.[repo] ?? config.repos?.[mainRepo];
  if (!entry) return 0;
  const settings = withDefaults(entry.settings);
  if (!settings.enabled) return 0;
  const isAgent = !!process.env.CLAUDECODE;
  if (!pusherSelected(settings.who, isAgent)) return 0;

  let blocked = false;
  for (const push of parsePushLines(stdin)) {
    if (!branchSelected(push.branch, settings.branches)) continue;
    const started = Date.now();
    const result = {
      id: randomUUID().slice(0, 8),
      at: new Date(started).toISOString(),
      project: entry.project,
      repo,
      branch: push.branch,
      remote,
      head: push.localSha,
      base: null,
      commits: [],
      pusher: isAgent ? "agent" : "person",
      verdict: "error",
      summary: "",
      findings: [],
      note: null,
      cached: false,
      durationMs: 0,
      costUsd: null,
    };
    const live = liveFile({
      id: result.id,
      at: result.at,
      project: entry.project,
      repo,
      branch: push.branch,
      pusher: result.pusher,
      pid: process.pid,
      phase: "preparing",
      commits: [],
      files: 0,
      added: 0,
      removed: 0,
      truncated: false,
      effort: settings.effort,
      timeoutSec: settings.timeoutSec,
      steps: [],
    });
    live.update({});
    try {
      if (process.env.REVIEW === "skip") {
        Object.assign(result, { verdict: "overridden", note: "REVIEW=skip" });
        say(`review: skipped for ${push.branch} (REVIEW=skip), and noted.`);
        continue;
      }
      const base = await baseFor(repo, remote, push);
      result.base = base;
      const range = base ? `${base}..${push.localSha}` : push.localSha;
      result.commits = ((await gitOk(repo, ["log", "--format=%s", "-50", range])) ?? "").split("\n").filter(Boolean);
      const excludes = settings.skip.map((g) => `:(exclude,glob)${g}`);
      let diff = base ? await git(repo, ["diff", "--no-color", "-M", base, push.localSha, "--", ".", ...excludes]) : await git(repo, ["show", "--no-color", "--format=", push.localSha, "--", ".", ...excludes]);
      if (!diff.trim()) {
        Object.assign(result, { verdict: "passed", summary: "Nothing to review (only skipped files changed)." });
        continue;
      }
      const truncated = diff.length > MAX_DIFF;
      live.update({ commits: result.commits, truncated, ...diffStats(diff) });
      if (truncated) diff = diff.slice(0, MAX_DIFF);

      // the same changes under the same settings: the same answer (Claude's and deepsec's kept apart)
      const keyOf = (...more) => createHash("sha256").update([base, push.localSha, settings.effort, settings.skip.join(","), ...more].join("\n")).digest("hex").slice(0, 32);
      const cacheFile = path.join(CACHE, `${keyOf()}.json`);
      const scanCacheFile = path.join(CACHE, `${keyOf("deepsec")}.json`);
      let review = JSON.parse(await fs.readFile(cacheFile, "utf8").catch(() => "null"));
      if (review) result.cached = true;
      let scan = settings.deepsec ? JSON.parse(await fs.readFile(scanCacheFile, "utf8").catch(() => "null")) : null;
      const scanCached = !!scan;
      // what deepsec looks at: the files the push changed (not deleted), less the skipped
      const changed = settings.deepsec && !scan ? deepsecFiles(((await gitOk(repo, base ? ["diff", "--name-only", "--diff-filter=d", base, push.localSha] : ["show", "--name-only", "--format=", "--diff-filter=d", push.localSha])) ?? "").split("\n"), settings.skip, DEEPSEC_MAX_FILES) : null;
      if (changed && !changed.files.length) scan = { findings: [], costUsd: null, files: 0, of: 0 };
      if (!review || (settings.deepsec && !scan)) {
        say(`review: ${review ? "" : `Claude is reviewing ${result.commits.length} commit(s) on ${push.branch}${truncated ? " (diff cut short for size)" : ""}`}${!review && changed && !scan ? " and " : ""}${changed && !scan ? `deepsec is scanning ${changed.files.length} file(s)` : ""}…`);
        const slot = await takeSlot(settings.timeoutSec * 1000, () => live.update({ phase: "waiting" }));
        if (!slot) {
          Object.assign(result, { verdict: "error", note: "two other reviews were still running: let through unreviewed" });
          say("review: busy (two reviews already running): let through unreviewed.");
          continue;
        }
        try {
          live.update({ phase: "reviewing", reviewingSince: new Date().toISOString(), deepsec: changed && !scan ? { files: changed.files.length, of: changed.of } : null });
          const scanStarted = Date.now();
          [review, scan] = await Promise.all([
            review ??
              claudeReview({
                repo,
                prompt: reviewPrompt({ project: entry.project, branch: push.branch, commits: result.commits, truncated }),
                diff,
                effort: settings.effort,
                timeoutMs: settings.timeoutSec * 1000,
                onStep: (text) => live.step(text),
              }),
            scan ??
              (changed
                ? (async () => {
                    const at = await checkoutAt(repo, push.localSha);
                    try {
                      const r = await deepsecScan({ project: entry.project, root: at.root, files: changed.files, effort: settings.effort, timeoutMs: settings.timeoutSec * 1000, onStep: (text) => live.step(text) });
                      return { ...r, files: changed.files.length, of: changed.of, durationMs: Date.now() - scanStarted };
                    } finally {
                      await at.done();
                    }
                  })()
                : null),
          ]);
        } finally {
          await fs.rm(slot, { recursive: true, force: true });
        }
        await fs.mkdir(CACHE, { recursive: true });
        if (!review.error && !result.cached) await fs.writeFile(cacheFile, JSON.stringify(review));
        if (scan && !scan.error && !scanCached) await fs.writeFile(scanCacheFile, JSON.stringify(scan));
      }
      if (scan) {
        result.deepsec = { files: scan.files ?? 0, of: scan.of ?? 0, findings: scan.findings?.length ?? 0, durationMs: scan.durationMs ?? 0, costUsd: scanCached ? null : (scan.costUsd ?? null), error: scan.error ?? null, cached: scanCached };
        if (scan.error) say(`review: deepsec couldn't scan (${scan.error}).`);
      }
      const scanFindings = scan?.findings ?? [];
      if (review.error && !scanFindings.length) {
        Object.assign(result, { verdict: review.error === "timeout" ? "timeout" : "error", note: review.error });
        say(`review: couldn't review (${review.error}): let through.`);
        continue;
      }
      const findings = [...(review.findings ?? []), ...scanFindings];
      const costs = [result.cached ? null : review.costUsd, result.deepsec?.costUsd].filter((c) => typeof c === "number");
      Object.assign(result, {
        summary: review.error ? `Claude couldn't review (${review.error}); deepsec's findings follow.` : review.summary,
        findings,
        costUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
      });
      result.verdict = verdictFor(findings, settings.blockAt);
      if (result.verdict === "passed") say(`review: ${push.branch}: nothing found.${result.cached ? " (as reviewed before)" : ""}`);
      else {
        say(`review: ${push.branch}: ${findings.length} finding(s)${result.cached ? " (as reviewed before)" : ""}. ${result.summary}`);
        printFindings(findings);
      }
      if (result.verdict === "blocked") {
        blocked = true;
        say("");
        say(`review: push to ${push.branch} STOPPED: findings at "${settings.blockAt}" or worse.`);
        say("        Fix them and push again, or, if they're wrong, push with REVIEW=skip (it is noted).");
        if (isAgent) say("        Agents: don't use --no-verify to get round this; fix the findings or ask the user.");
      }
    } catch (e) {
      Object.assign(result, { verdict: "error", note: String(e?.message ?? e).split("\n")[0].slice(0, 300) });
      say(`review: couldn't review (${result.note}): let through.`);
    } finally {
      result.durationMs = Date.now() - started;
      await saveResult(result).catch(() => {});
      await live.end();
    }
  }
  return blocked ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    say(`review: ${e?.message ?? e}: let through.`);
    process.exit(0);
  },
);

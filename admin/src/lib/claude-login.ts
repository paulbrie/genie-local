import "server-only";

import { execFile } from "node:child_process";

import { unshielded } from "@/lib/oom-shield.mjs";
import { readStatus, recheckMs, type LoginReading } from "@/lib/claude-login-core";

/**
 * When the box's Claude login ends, from `claude auth status` (its JSON, and its text form for the earlier day of the
 * range it names): the command and nothing else, never ~/.claude or its credential files. What the command also prints
 * (email, organisation, plan) is dropped by readStatus before anything is kept. One answer is shared by everybody
 * looking, kept for as long as claude-login-core's recheckMs says; "Check again" asks anew, at most every 10 seconds.
 *
 * The admin runs under systemd as genie with a bare PATH, where the CLI (~/.local/bin/claude) isn't found, so the
 * command is run by its path when it is there, with HOME set. CLAUDE_AUTH_BIN replaces it (a test's fake command).
 */

const TIMEOUT_MS = 15_000;
const FORCE_GAP_MS = 10_000;

export type LoginCheck = { reading: LoginReading; checkedAt: number };

let cached: (LoginCheck & { until: number }) | null = null;
let inflight: Promise<LoginCheck> | null = null;
let lastRun = 0;

function binary(): { file: string; env: NodeJS.ProcessEnv } {
  const home = process.env.HOME || "/home/genie";
  const local = `${home}/.local/bin`;
  const path = (process.env.PATH ?? "").split(":").includes(local) ? process.env.PATH : `${local}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`;
  return { file: process.env.CLAUDE_AUTH_BIN || "claude", env: { ...process.env, HOME: home, PATH: path } };
}

/** The command's stdout, or null when it didn't run, failed without output, or took too long. (A signed-out CLI may exit non-zero with its JSON.) */
function run(flag: "--json" | "--text"): Promise<string | null> {
  const { file, env } = binary();
  const [f, ...head] = unshielded([file, "auth", "status", flag]);
  return new Promise((resolve) => {
    execFile(f, head, { env, cwd: "/tmp", timeout: TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 256 * 1024, windowsHide: true }, (_err, stdout) => {
      resolve(typeof stdout === "string" && stdout.trim() ? stdout : null);
    });
  });
}

async function check(): Promise<LoginCheck> {
  lastRun = Date.now();
  const [json, text] = await Promise.all([run("--json"), run("--text")]);
  const reading = readStatus(json, text);
  const checkedAt = Date.now();
  cached = { reading, checkedAt, until: checkedAt + recheckMs(reading, checkedAt) };
  return { reading, checkedAt };
}

/** The shared answer; `fresh` asks the command again (unless it was asked within the last 10 seconds). */
export async function claudeLogin(fresh = false): Promise<LoginCheck> {
  const now = Date.now();
  if (cached && now < cached.until && !(fresh && now - lastRun >= FORCE_GAP_MS)) return cached;
  if (!inflight) {
    inflight = check().finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

import "server-only";

import { spawn } from "node:child_process";

import { unshielded } from "@/lib/oom-shield.mjs";

/**
 * Run the server's already-authenticated Claude Code CLI headlessly and return
 * its result text. No API key — it uses the host's OAuth/subscription session
 * (~/.claude). Shared by the Jarvis narrator (/api/narrate) and Q&A (/api/ask).
 *
 * Notes that matter:
 *  - `stdio: ["ignore", …]` (stdin = /dev/null) is REQUIRED — without a TTY the
 *    CLI otherwise blocks waiting for piped stdin and the request hangs.
 *  - All tools are disallowed so a prompt can only produce text (never read files
 *    or run bash), and we run from a neutral cwd so no project CLAUDE.md is pulled
 *    into context.
 *  - SIGKILL on timeout so a wedged call can't pin the route open.
 */
export function runClaude(
  prompt: string,
  opts: { model?: string; timeoutMs?: number } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    // at the box's normal OOM standing, not the admin's (src/lib/oom-shield.mjs)
    const [file, ...head] = unshielded(["claude"]);
    const child = spawn(
      file,
      [
        ...head,
        "-p",
        prompt,
        "--model",
        opts.model ?? "claude-haiku-4-5",
        "--output-format",
        "json",
        "--disallowed-tools",
        "Bash",
        "Edit",
        "Write",
        "Read",
        "Glob",
        "Grep",
        "WebFetch",
        "WebSearch",
        "Task",
        "NotebookEdit",
        "TodoWrite",
      ],
      {
        cwd: "/tmp",
        env: { ...process.env, HOME: process.env.HOME ?? "/home/genie" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("claude timed out"));
    }, opts.timeoutMs ?? 40_000);

    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(err.trim() || `claude exited ${code}`));
        return;
      }
      try {
        const env = JSON.parse(out) as { is_error?: boolean; result?: string };
        if (env.is_error || typeof env.result !== "string") {
          reject(new Error("claude returned an error"));
          return;
        }
        resolve(env.result);
      } catch (e) {
        reject(e as Error);
      }
    });
  });
}

/** Files a read-only run may never open, whatever the folder: env files, keys, certificates, secret folders, git's own store. */
export const READ_ONLY_DENY = [
  "Read(./.env)",
  "Read(./.env.*)",
  "Read(**/.env)",
  "Read(**/.env.*)",
  "Read(**/*.pem)",
  "Read(**/*.key)",
  "Read(**/*.p12)",
  "Read(**/*.pfx)",
  "Read(**/id_rsa*)",
  "Read(**/id_ed25519*)",
  "Read(**/secrets/**)",
  "Read(**/.git/**)",
  "Read(**/node_modules/**)",
  "Read(**/.mcp.json)",
  "Read(**/.claude/**)",
];

/**
 * Run the CLI headlessly in a folder with Read, Glob and Grep and nothing else: no Bash, no edits, no web, no MCP
 * servers (the project's .mcp.json would otherwise give it the trackers and the box's local-genie), the files in
 * READ_ONLY_DENY refused whatever it asks, and its answer held to `schema` (--json-schema). For the portal's planning
 * turns (src/lib/portal/discovery.ts): it looks at what the project has and answers in JSON. Resolves the answer's
 * text (the structured output as JSON text when the CLI gives it apart).
 */
export function runClaudeReadOnly(
  prompt: string,
  opts: { cwd: string; model?: string; timeoutMs?: number; schema?: object; maxTurns?: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const [file, ...head] = unshielded(["claude"]);
    const child = spawn(
      file,
      [
        ...head,
        "-p",
        prompt,
        "--model",
        opts.model ?? "opus",
        "--output-format",
        "json",
        "--no-session-persistence",
        "--max-turns",
        String(opts.maxTurns ?? 60),
        "--allowed-tools",
        "Read",
        "Glob",
        "Grep",
        "--disallowed-tools",
        "Bash",
        "Edit",
        "Write",
        "MultiEdit",
        "NotebookEdit",
        "WebFetch",
        "WebSearch",
        "Task",
        "Agent",
        "TodoWrite",
        "--mcp-config",
        '{"mcpServers":{}}',
        "--strict-mcp-config",
        "--settings",
        JSON.stringify({ permissions: { deny: READ_ONLY_DENY } }),
        ...(opts.schema ? ["--json-schema", JSON.stringify(opts.schema)] : []),
      ],
      {
        cwd: opts.cwd,
        env: { ...process.env, HOME: process.env.HOME ?? "/home/genie" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("claude timed out"));
    }, opts.timeoutMs ?? 240_000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(err.trim().split("\n").slice(-3).join(" ") || `claude exited ${code}`));
        return;
      }
      try {
        const env = JSON.parse(out) as { is_error?: boolean; result?: string; structured_output?: unknown };
        if (env.is_error) {
          reject(new Error(typeof env.result === "string" ? env.result.slice(0, 300) : "claude returned an error"));
          return;
        }
        if (env.structured_output !== undefined && env.structured_output !== null) {
          resolve(JSON.stringify(env.structured_output));
          return;
        }
        if (typeof env.result !== "string") {
          reject(new Error("claude returned no result"));
          return;
        }
        resolve(env.result);
      } catch (e) {
        reject(e as Error);
      }
    });
  });
}

/** Pull a JSON object out of possibly-fenced model text. Throws on no JSON. */
export function extractJson(raw: string): unknown {
  let t = raw.trim();
  t = t.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  if (a >= 0 && b > a) t = t.slice(a, b + 1);
  return JSON.parse(t);
}

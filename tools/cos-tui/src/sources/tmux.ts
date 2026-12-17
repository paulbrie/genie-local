// Sending straight into a tmux pane, on a tmux server of its own (`tmux -L <socket>`): how the tests check sending,
// and the shape a route of the admin's could take (README, "Live"). The message goes in as one bracketed paste, so its
// line breaks stay line breaks and nothing in it is read as a key; Enter is pressed only after the screen was read
// again and shows no choice waiting. The default tmux server is refused: that is where the live sessions are.

import { spawn } from "node:child_process";

import type { SendResult } from "../model.ts";
import { screenState } from "../screen.ts";

export type Run = (args: string[], input?: string) => Promise<{ ok: boolean; out: string; err: string }>;

export function tmuxRunner(socket: string): Run {
  if (!socket || socket === "default") throw new Error("tmux sending needs a server of its own (-L <socket>), never the default one");
  return (args, input) =>
    new Promise((resolve) => {
      const p = spawn("tmux", ["-L", socket, ...args], { stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("error", (e) => resolve({ ok: false, out, err: String(e) }));
      p.on("close", (code) => resolve({ ok: code === 0, out, err }));
      p.stdin.end(input ?? "");
    });
}

export function createTmuxSender(o: { socket: string; target: string; run?: Run; settleMs?: number }) {
  const run = o.run ?? tmuxRunner(o.socket);
  const settle = o.settleMs ?? 80;
  const buffer = `cos-tui-${process.pid}`;
  const screen = async () => {
    const r = await run(["capture-pane", "-p", "-J", "-t", o.target]);
    return r.ok ? r.out : null;
  };
  return {
    target: `tmux -L ${o.socket}, pane ${o.target}`,
    async send(text: string): Promise<SendResult> {
      const before = await screen();
      if (before === null) return { ok: false, reason: `There's no pane ${o.target} on tmux -L ${o.socket}.` };
      if (screenState(before) === "prompt") return { ok: false, reason: "It is waiting on a choice in its terminal. Answer that there first; your message is kept." };
      if (!(await run(["load-buffer", "-b", buffer, "-"], text)).ok) return { ok: false, reason: "tmux refused the message (load-buffer)." };
      if (!(await run(["paste-buffer", "-p", "-d", "-b", buffer, "-t", o.target])).ok) return { ok: false, reason: "tmux refused the message (paste-buffer)." };
      await new Promise((r) => setTimeout(r, settle));
      const after = await screen();
      if (after === null || screenState(after) === "prompt") {
        return { ok: false, reason: "A choice came up as the message went in: it is there but not sent. Look at its terminal." };
      }
      if (!(await run(["send-keys", "-t", o.target, "Enter"])).ok) return { ok: false, reason: "tmux refused Enter." };
      return { ok: true };
    },
  };
}

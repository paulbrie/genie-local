// A long job over many items, on a box shared with other agents: worker threads (half the cores unless told), at a
// lower priority, its progress drawn live in a terminal and logged in a line every few seconds elsewhere.
//
//   node job.ts [--workers N] [--nice N] [--no-tui]
//
// Change task.ts; the rest is the harness (README.md).

import { readdirSync } from "node:fs";
import os from "node:os";
import { isMainThread, parentPort, Worker } from "node:worker_threads";

import { runApp } from "tui";

import { line, plan, type Progress } from "./plan.ts";
import { type Item, items, work } from "./task.ts";
import { progressView } from "./view.ts";

if (!isMainThread) {
  // a worker: one item at a time, as the main thread hands them out
  parentPort!.on("message", async (item: Item) => {
    try {
      await work(item);
      parentPort!.postMessage({ id: item.id, ok: true });
    } catch (e) {
      parentPort!.postMessage({ id: item.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });
} else {
  await main();
}

/** The process's threads (Linux); just the process elsewhere. */
function threads(): number[] {
  try {
    return readdirSync("/proc/self/task").map(Number);
  } catch {
    return [0];
  }
}

async function main() {
  const all = await items();
  const cores = os.availableParallelism();
  const p = plan(process.argv.slice(2), process.env, cores, all.length, !!process.stdout.isTTY);
  // Every thread of the process (Node's own started already), before the workers: a thread takes the priority of
  // the one that creates it.
  for (const tid of threads()) {
    try {
      os.setPriority(tid, p.nice);
    } catch {
      // (already nicer than that)
    }
  }

  const progress: Progress = { total: all.length, done: 0, failed: 0, startedAt: Date.now(), perSecond: [0], running: Array(p.workers).fill(null), stopping: false, endedAt: null };
  const failures: string[] = [];
  const queue = [...all];
  const log = (s: string) => (p.tui ? failures.push(s) : console.log(s));

  const app = p.tui ? runApp({ rows: Math.min(p.workers, 8) + 3, ...progressView("job", () => progress, p, cores, () => (progress.stopping = true)) }) : null;
  const second = setInterval(() => {
    progress.perSecond = [...progress.perSecond, 0].slice(-60);
    app?.redraw();
  }, 1000);
  const logLine = p.tui ? null : setInterval(() => console.log(line(progress, Date.now())), 5000);
  // Ctrl+C: the first stops handing out work, the second quits at once
  process.on("SIGINT", () => {
    if (progress.stopping) process.exit(130);
    progress.stopping = true;
    log("stopping: finishing what's running (Ctrl+C again to quit now)");
  });

  await Promise.all(
    progress.running.map(
      (_, slot) =>
        new Promise<void>((resolve) => {
          const w = new Worker(new URL(import.meta.url));
          const next = () => {
            const item = progress.stopping ? undefined : queue.shift();
            if (!item) {
              progress.running[slot] = null;
              void w.terminate().then(() => resolve());
              return;
            }
            progress.running[slot] = { id: item.id, since: Date.now() };
            w.postMessage(item);
          };
          w.on("message", (m: { id: string; ok: boolean; error?: string }) => {
            if (m.ok) progress.done++;
            else {
              progress.failed++;
              log(`${m.id}: ${m.error}`);
            }
            progress.perSecond[progress.perSecond.length - 1]++;
            app?.redraw();
            next();
          });
          w.on("error", (e) => {
            log(`worker ${slot + 1}: ${e.message}`);
            resolve();
          });
          next();
        }),
    ),
  );

  clearInterval(second);
  if (logLine) clearInterval(logLine);
  progress.endedAt = Date.now();
  if (app) {
    app.redraw();
    app.settle(true);
    app.stop();
    // what failed, under the screen's last frame
    for (const f of failures) console.log(f);
  } else console.log(`${progress.stopping ? "stopped" : "done"}: ${line(progress, Date.now())}`);
  process.exitCode = progress.failed ? 1 : 0;
}

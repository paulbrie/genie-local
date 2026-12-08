// The admin's process runs with OOMScoreAdjust=-900 (ops/admin.service): when the box runs out of memory, the kernel
// takes it last. A child inherits that standing, and most of what the admin starts is exactly what should go first
// when memory runs out: tmux (every agent's pane descends from its server), a project's app, claude, a browser, an
// npm ci, the deploy's build. `unshielded(argv)` runs argv at the box's normal standing (oom_score_adj 0): a process
// may always raise its own, it's lowering it that needs root. The admin's pid stays the command's (sh execs it).
//
// Plain Node ESM, so the Next side and the custom server (server/*.mjs) share it. deploy/box-guard.sh is the other half.

/** The shell line: back to 0 (silently where /proc isn't writable), then the command in its place. */
export const UNSHIELD = 'echo 0 > /proc/self/oom_score_adj 2>/dev/null; exec "$@"';

/** `argv`, to run as a child of the admin at oom_score_adj 0: [file, ...args] for spawn / execFile. */
export function unshielded(argv) {
  return ["/bin/sh", "-c", UNSHIELD, "sh", ...argv];
}

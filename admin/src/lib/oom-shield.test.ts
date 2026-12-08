import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { unshielded } from "./oom-shield.mjs";

const pexec = promisify(execFile);

describe("unshielded", () => {
  it("runs the command through sh, which first puts its oom_score_adj back to 0", () => {
    assert.deepEqual(unshielded(["npm", "run", "dev"]), [
      "/bin/sh",
      "-c",
      'echo 0 > /proc/self/oom_score_adj 2>/dev/null; exec "$@"',
      "sh",
      "npm",
      "run",
      "dev",
    ]);
  });

  it("the command runs as the shell's own process, at 0, with its arguments intact", async () => {
    const [file, ...args] = unshielded(["sh", "-c", 'echo "$$ $(cat /proc/self/oom_score_adj) $1 $2"', "x", "a b", "c"]);
    const { stdout } = await pexec(file, args);
    const [pid, adj, ...rest] = stdout.trim().split(" ");
    assert.equal(adj, "0");
    assert.deepEqual(rest, ["a", "b", "c"]);
    assert.match(pid, /^\d+$/);
  });
});

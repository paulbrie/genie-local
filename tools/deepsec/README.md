# deepsec for the review before push

[deepsec](https://deepsec.sh/docs/getting-started) (Vercel Labs) is a security
scanner. Here it runs inside the review before push: when a project's Git tab
has **A security scan with deepsec too** ticked, the pre-push hook
(`admin/scripts/review-hook.mjs`) has deepsec investigate the files the push
changed, alongside Claude's review.

- **What it scans:** the first 25 changed files, not deleted or skipped, at the
  pushed commit. If that commit isn't checked out, it reads a throwaway
  worktree, removed afterwards.
- **How:** `deepsec process --files-from -` in direct mode, `--agent claude
  --model opus`, thinking as hard as the review's effort, two agents at once.
  It runs within the review's time limit and slot.
- **Findings:** they join Claude's, marked "deepsec". Critical and high count
  as high, medium and high-bug as medium, bug and low as low. They stop the push
  the same way, and Create ticket works on them.
- **Auth:** the box's own `claude` login (`deepsec.config.mjs`: the local
  route), so no API key or gateway is involved.
- **Data:** under `REVIEW_DIR/deepsec` (`DEEPSEC_DATA_ROOT`). Results are
  cached per pushed range, as Claude's review is.

## Install

It takes 270 MB, so it isn't installed until a project turns it on. Saving that
setting runs, in the background:

```console
$ cd /opt/project/tools/deepsec && npm ci --ignore-scripts --omit=optional
```

Its log goes to `/tmp/projects/deepsec-install.log`.

- `--ignore-scripts`: neither deepsec nor what it uses needs an install script.
- `--omit=optional`: this leaves out Codex's binary (408 MB) and the Agent
  SDK's own copy of `claude` (409 MB). The hook points the SDK at the box's
  `claude` (`CLAUDE_CODE_EXECUTABLE`).

An update from GitHub reinstalls it when its lockfile changes, if it is
installed.

## Caveat

deepsec's agent gets `Read`, `Glob`, `Grep` and `Bash`, which is more than the
review's read-only Claude. It runs Bash in Claude Code's sandbox when the
sandbox can start. On Linux that needs `bubblewrap` and `socat`; without them it
runs unsandboxed.

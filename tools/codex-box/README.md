# codex-box: Codex in a locked-down container

`codex-box` runs the Codex CLI on a copy of one commit of a project, in a Docker
container that can't read or change anything else on this server, whatever
Codex (or code it runs) tries. Nothing depends on Codex obeying: the limits
are the container's, the kernel's and the egress filter's. The work comes back
as a patch file; nothing is applied.

```console
$ codex-box build                     # once: the image (downloads Debian packages and Codex 0.177.4, sha256 checked)
$ codex-box login                     # once: the box's own ChatGPT login (device code; never ~/.codex)
$ codex-box check [--project armata]  # the break-out tests (+ the project's checks in a box)
$ codex-box run --project armata --commit <sha> --prompt task.md [--model M] [--memory 8g] [--cpus 2] [--time 90m] [--disk 2g]
$ codex-box status | clean [--all] [--jobs [--older-than DAYS]] [--image]
```

`codex-box` is `/opt/project/tools/codex-box/codex-box` (Python 3, standard
library only). One job or login runs at a time (they share the login, and two
renewals of one login would break each other).

The same image and lockdown also run Codex with the owner's own model, Muse, as
its model: `muse run` (`tools/muse/README.md`, "Step 2"). There the box's only
way out is the muse gate in place of this filter, and the box has no login.

## What a job does

1. Checks the project is in `projects.toml`, the commit exists, the prompt is a
   UTF-8 file under 256 KB.
2. Makes a standalone copy: a new repository (`git init --template=`) that
   fetches just that commit from the repo (its history, no other branches or
   tags; objects copied, not linked) and checks it out on a branch
   `codex-box`. No remote, no hooks, no alternates, no worktree link back, no
   ignored files (so no `.env`). Refuses if tracked files look like secrets
   (`.env`, keys, `.npmrc`...); codex-box's own jobs always (only `muse run`
   passes `make_copy` an `allow`, for genie-local's `.npmrc` of plain settings:
   tools/muse/README.md). The real checkout is only read.
3. Starts the job's egress filter (`egress-proxy.py`) on a unix socket in the
   job folder.
4. Creates a Docker volume backed by tmpfs (`--disk`, default 2 GB, counted in
   the box's memory) and copies the commit into it. The box writes nothing to
   the server's disk: its root is read-only, `/tmp` and its home are tmpfs, its
   output goes to the launcher through pipes with size caps.
5. Runs Codex in the box: `codex exec --json` on `/box/work`, the prompt on stdin.
6. Hands the work back from a fresh container (below), then removes the
   volume, the containers, the filter and the copy.

The job folder, `/opt/project/.codex-box/jobs/<job>/` (mode 700, git-ignored):
`changes.patch`, `changes.txt` (files, modes, warnings), `last-message.md`,
`log.jsonl` (Codex's events), `stderr.log`, `egress.log` (the filter's
decisions, names only), `job.json`.

Apply after review, in a checkout at that commit:
`git apply --check changes.patch && git apply changes.patch`.

## The box

`--network none` (only loopback), `--read-only`, `--cap-drop ALL`,
`no-new-privileges`, Docker's default seccomp and AppArmor profiles,
user 61000 (no account on the host, not 1000), private pid/ipc/cgroup
namespaces, `--init`, `--rm`, `--pids-limit 1024`, `--memory 8g` with no swap
and `--oom-score-adj 800` (an out-of-memory kills processes in the box, first),
`--cpus 2`, a time limit (default 90 min, enforced by the launcher, and by a
watchdog if the launcher dies), no devices, no Docker socket, no host mounts
but: the job's volume, the project's `node_modules` read-only (with the caches
listed under `hide` covered by empty tmpfs), and the filter's socket folder
read-only. The environment is an allowlist (`box_args` in `codexbox.py`).

The image (`Dockerfile`): Node 24 and npm, git, ripgrep, CA certificates,
Codex 0.177.4 and its code-mode host (both checked against GitHub's digests
and the binaries already installed here), the entrypoint (`box/entry.sh`) and
the forwarder (`box/forward.mjs`). No curl, ssh, python, compiler, yarn,
corepack or setuid programs. About 735 MB unpacked; 250 MB of it is the
`node:24-trixie-slim` base already on the server.

**Codex's own sandbox is off inside the box.** Its Linux sandbox needs
bubblewrap, which needs user namespaces, which Docker's seccomp profile
refuses (`unshare -U` fails in the box; the check shows it). Loosening the
container to let it work would weaken the real boundary, so the container is
the boundary and Codex runs with `--dangerously-bypass-approvals-and-sandbox`
there. `box/entry.sh` refuses to start Codex unless it sees the box: not root,
no capabilities, no_new_privs, a seccomp filter, `docker-default` AppArmor, a
read-only root, no network interface but `lo`, the filter's socket. The
launcher never runs Codex on the host.

What runs in the box: the project's typecheck, lint and unit tests (the check
runs armata's). What can't: anything needing the network, a database or a
browser (`npm install`, `npm run build`'s fetches and migrations, e2e).

`node_modules` is mounted read-only from the project: dependencies are
installed outside (the box has no npm registry). Before each job the launcher
refuses links out of it and secret-like files in it. Its caches of other work
(`.vitest-cache`, `.vite`) are hidden.

## The way out: the egress filter

The box's only way out is a unix socket to `egress-proxy.py` on the host,
reached through `127.0.0.1:3128` in the box (`HTTPS_PROXY`). The filter:
CONNECT only, port 443 only, exact names from `allowlist.txt` (checked before
any DNS lookup, so names can't leak through DNS), resolved by the filter
itself to IPv4, refused if any address is private, loopback, link-local
(cloud metadata), shared, reserved or multicast, then connected to that
address; the TLS ClientHello's SNI must be the same name (no Encrypted
ClientHello). It logs names and byte counts, never content, capped at 4 MB.

`allowlist.txt`, found by running Codex in the box with nothing allowed and
reading the refusals (a device login, and `codex exec` with a made-up login):

- `auth.openai.com`: sign-in (device code, polling, token exchange) and renewal.
- `chatgpt.com`: Codex with a ChatGPT login: the model and its model list
  (`/backend-api/codex/...`), account checks.

Not allowed, seen refused: `api.github.com` (`codex doctor`'s release check),
`api.openai.com` (API-key mode only). After the first real job, read
`egress.log` for `DENY` lines; add a name only with its reason.

## Handing the work back

The job's tmpfs is never read by the host. A fresh container (no process of
the box's alive, the volume mounted read-only, no network) builds the patch
with a new git directory in its `/tmp`: the launcher's clone for the base
objects, the box's files as the work tree, attributes from an empty tree,
global and system config off, `core.hooksPath=/dev/null`, no fsmonitor,
`--no-ext-diff --no-textconv`. The box's `.git` (config, hooks, filters,
submodules) is never read. Links stay links (their target is text in the
patch); pipes and unreadable files are listed, not handed back. Output is a
framed stream on stdout with caps.

On the host, `git apply --cached` reads the patch into a temporary index of
the launcher's clone (never a box's files; no work tree written), and
`git diff --cached --raw -z` gives the files and modes for `changes.txt`,
every name escaped. Warnings: `package.json`, lockfiles, npm and node
settings, tool configs, `scripts/`, `migrations/`, CI, `.gitattributes`,
`.gitmodules`, `CLAUDE.md`/`AGENTS.md`/`.claude/`, links (with targets),
submodules, new executables, odd names, binaries.

## The login

`codex-box login` runs `codex login --device-auth` in a box: open
`https://auth.openai.com/codex/device`, sign in, enter the code it shows (if
the page refuses it, device-code sign-in may need turning on in ChatGPT's
security settings). The
login is the box's own: `/opt/project/.codex-box/login/auth.json` (mode 600),
handed to each job's box on stdin and taken back after the job only if it is
still the same account's login file (a renewal). It never touches `~/.codex`.

**The box can read its own login**, by design: Codex needs it. Code in the box
can therefore use that ChatGPT account through `chatgpt.com` for anything the
login allows (its chats, Codex cloud, connectors), and can send what it sees
(the project copy) to OpenAI. Use a ChatGPT account for the box whose access
you accept for that.

## The check

`codex-box check` runs the break-out tests as code, with the same mounts,
limits and filter as a job (plus a few test-only names for the filter that
resolve to private addresses); each attempt has a control showing the probe
works where allowed. It reads no secret: host controls check that paths exist
(`os.access`, `lstat`) and read only decoy files it creates and removes.
Report: `/opt/project/.codex-box/logs/check-*.txt`. `--project armata` adds
the project's `checks` from `projects.toml` in a box (typecheck, lint, the
lite tests); `--skip-bombs` leaves out the memory, process, disk and time ones.

## What it doesn't close

- Kernel and Docker flaws: the box shares the host's kernel. An escape lands
  as uid 61000 (no account, not in the docker group), still a foothold.
- Everything that can reach the allowed hosts can send data there: the code,
  its outputs, and (through ChatGPT features such as web search, which the
  box's Codex config turns off, but code in the box could ask for) to places
  OpenAI's servers fetch. The filter sees names, not paths.
- The box's own login, above.
- Same-CDN fronting: the filter checks SNI, not the HTTP Host inside TLS.
- A box can deny itself service (fill its tmpfs, its process table, the
  filter's 256 connections); its neighbours keep their memory, CPU and disk.

## Files

`codex-box` (the command), `codexbox.py` (launcher), `checks.py` and
`check/probes.mjs` (the break-out tests; the probes are mounted into check
boxes only), `egress-proxy.py` (the filter), `allowlist.txt`, `projects.toml`
(the projects allowed), `Dockerfile`, `box/entry.sh`, `box/forward.mjs`.

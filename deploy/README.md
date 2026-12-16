# deploy/ — replicate the Genie server on a fresh Ubuntu 24.04 box

Reproduces the reference server documented in the top-level [`README.md`](../README.md):
Node 24 (>= 24.22.1), PostgreSQL 17 (PGDG), nginx, tmux, the Claude Code CLI, the **admin**
Next.js dashboard (systemd: PROD `next start` at `/admin` on :3002 and an
on-demand DEV `next dev` at `/admin-dev` on :3003, behind nginx :3000), the
`genie-stats` publisher, and (optionally) code-server.

## Files

| File | What it does |
|------|--------------|
| `install.sh` | The installer. Idempotent — safe to re-run. |
| `setup-server.mjs` | First-boot wizard on :3000 `/setup`; captures the public host (no domain is hardcoded) so `install.sh` bakes it into the units + nginx. |
| `test-docker.sh` | Builds a systemd-enabled Ubuntu 24.04 container and runs `install.sh` against it, then verifies HTTP + services. |
| `code-server.sh` | VS Code in the browser at `/vscode/`, behind the admin login. Run by `install.sh`; on its own on a box installed without it (idempotent). |
| `box-guard.sh` | The admin keeps running when the box runs out of memory (see below). Run by `install.sh`; on its own too. |
| `vendor/vps-stats/` | The private `@genie/vps-stats` package (not on npm), installed globally by the script. |

## Install on a real server

```bash
sudo ./deploy/install.sh
```

On first run it starts a **setup wizard** on :3000 — open the box's public URL at
**`/setup`** and confirm the detected hostname. That host (no domain is hardcoded)
is baked into the systemd units as `APP_PUBLIC_HOSTS` and the nginx `server_name`.
It then clones the repo to `/opt/project`, generates secrets into
`admin/.env.local` (chmod 600), creates the Postgres role/db, runs Drizzle
migrations, does the production build (`.next-prod`), installs the systemd units +
nginx site, and starts everything.

Configure via env vars (all optional — see the header of `install.sh`). Passing
`PUBLIC_HOST` **skips the wizard** for an unattended install:

```bash
sudo PUBLIC_HOST=my.host.example \
     ADMIN_USER=admin ADMIN_PASSWORD=... \
     DB_PASSWORD=... GENIE_VPS_TOKEN=... \
     ./deploy/install.sh
```

Key knobs: `GENIE_USER`, `REPO_URL`, `SOURCE_DIR` (copy a local tree instead of
cloning), `INSTALL_DIR`, `PG_MAJOR`, `INSTALL_CODE_SERVER`, `START_SERVICES`,
`RUN_MIGRATIONS`.

After it finishes, edit `/opt/project/.mcp.json` and replace
`REPLACE_WITH_GENIE_VPS_TOKEN` with the server's real Genie API token.

A `.mcp.json` already there (the genie manager writes one with its `genie-*` servers) is kept,
with `local-genie` added to it when missing. The admin approves that file's servers (`local-genie`, the `genie-*` ones) by name in
`~genie/.claude/settings.json` each time it starts (`enabledMcpjsonServers`), so every
Claude session on the box, an agent's included, loads them without the dialog that asks
on a session's first start. A server missing from an agent's `claude mcp list` means the
admin hasn't started since `.mcp.json` was written: `sudo admin-ctl deploy`, or say yes once in
a terminal under `/opt/project`.

## code-server (VS Code in the browser)

`install.sh` runs `deploy/code-server.sh` (`INSTALL_CODE_SERVER=1`, the default):
code-server from its own installer, `~genie/.config/code-server/config.yaml`
(`127.0.0.1:$CODE_SERVER_PORT`, `auth: none`, written only when missing),
`code-server.service` with the bind pinned on its command line and the workspace
at `/opt/project`, and the nginx `/vscode/` locations gated by `auth_request`
against the admin's `/api/authcheck`, so the admin login is the only login (an
admin session already gives a terminal as `genie`; code-server's own password
would be a second login for nothing). On a box installed without it, the admin's
**VS Code** link gives 404; the script is idempotent and puts it right:

```bash
sudo /opt/project/deploy/code-server.sh
```

It leaves alone what is already right: a `config.yaml` that exists (password and
all), a running code-server whose unit did not change, an nginx site that already
routes `/vscode/`. Knobs: `CODE_SERVER_PORT`, `ADMIN_PORT` (3002), `START=0`
(write, don't start), `WITH_NGINX=0` (leave nginx alone); `--nginx-block` prints
the nginx locations, which is how `install.sh` takes them for the site it writes.
The Genie manager's genie-local recipe installs with it and runs the script on
every upgrade in place.

## Box guard

`install.sh` ends its units step with `deploy/box-guard.sh` (idempotent; on a box
already installed: `sudo deploy/box-guard.sh`), so the admin keeps running when
the box runs out of memory. On 2026-12-06 that needed root to recover from, twice:
the kernel's OOM killer picks one process by size and standing, anywhere on the
box, and it picked a job in the admin's cgroup (systemd restarted the admin over
it), then genie's user manager (every project's app went with it). The layers:

- **A cap on everything but the admin.** `user.slice` — genie's user manager
  (every terminal and agent pane, every project's app and job) and the SSH
  sessions — is capped at RAM less a reserve (a quarter, 4 GB at least: 24 GB of
  32). Docker containers go to `spiridus-containers.slice` (a quarter of RAM;
  `cgroup-parent` in `/etc/docker/daemon.json`, with `live-restore` so a daemon
  restart keeps them running), code-server to 3 GB. Running out in one of them
  kills the largest process *in it*: the admin, nginx and PostgreSQL in
  `system.slice` never come up.
- **The OOM killer's order**, for when it still runs box-wide: `admin.service`
  (`OOMScoreAdjust=-900`) and the user manager (systemd's default of 100 is why
  it was the one killed) go last; what they start runs at 0
  (`admin/src/lib/oom-shield.mjs` wraps the admin's children — tmux's server, a
  run, claude, npm ci, the deploy's build; `DefaultOOMScoreAdjust=0` for the
  manager's services). A child killed in the admin's cgroup is not the admin
  failing (`OOMPolicy=continue`; the default, stop, restarted it), and it comes
  back whatever happened (`Restart=always`).
- **Its share**: `MemoryMin=512M` / `MemoryLow=1G` keep its working set from
  reclaim (`system.slice` carries the same: a parent bounds its children's
  protection), `CPUWeight=1000` / `IOWeight=1000` give it ten times its
  siblings' share under contention.
- **systemd-oomd** (apt; `INSTALL_OOMD=0` skips it): when memory pressure under
  the user manager stays over 50% for 20 s — the thrashing that comes before the
  OOM killer — it kills the scope behind it (one pane, one app).

A project's app runs in a scope of its own with `OOMPolicy=kill` (the whole run
goes when one of its processes does) and the caps its settings give it. A heavy
job still belongs in a capped scope of its own (`AGENTS.MD`): the slice cap is
the box's guard, not the job's.

Knobs: `GUARD_DOCKER=0` leaves Docker alone, `GUARD_LIVE=0` the running user
managers (their `oom_score_adj`, a `daemon-reexec`). The admin's own settings
live in its unit and apply at its next restart (a deploy).

## Deploys

The admin deploys itself (the toolbar's "Deploy N commits", the Services page, or
`sudo admin-ctl deploy`) from a **commit**, never from `/opt/project/admin`, where
several agents edit at once: what is uncommitted there neither blocks a deploy nor
ships with it. `admin-ctl` (root, `admin/ops/admin-ctl`) only takes the lock, picks
the slot, switches it live and restarts the service; everything else runs as genie:

```
~genie/admin-release/
  current -> slot-b        what admin.service runs (`admin-ctl serve`)
  slot-a/  slot-b/         the live release and the one before it (the rollback)
    RELEASE                "<sha> <epoch>": written last; a slot without it is no release
    admin/                 `git archive <sha> admin` (no .git), .env.local -> /opt/project/admin's,
                           node_modules (hard links to the checkout's when its installed packages are
                           exactly this commit's package-lock.json, else its own `npm ci`),
                           .next-prod (built here; its webpack cache stays valid, the path never changes)
  .deploy/admin-release.sh the commit's own build steps (admin/ops/admin-release.sh), run as genie
```

A deploy: origin's tip of the branch (fetched; `--commit <sha>` for another, which
is what the toolbar passes), exported into the slot that isn't live, built in a
scope capped at 20 GB (a build peaks around 17), then that commit's migrations
(always: `--migrate` is implied), then `current` switches and `admin.service`
restarts. A build or a migration that fails leaves `current` and the live admin
as they were. `sudo admin-ctl rollback` switches back to the other slot when it
holds a whole release (migrations stay applied). `admin.service` runs
`admin-ctl serve` through `/etc/systemd/system/admin.service.d/10-admin-release.conf`,
which the first such deploy writes; with no release yet it serves the checkout as
before. The checkout itself is still fast-forwarded by the toolbar (`--autostash`
only when edits are in the way), but the deploy doesn't depend on that pull.

What the live admin still takes from `/opt/project`: `admin/.env.local`, the
`tools/` folders (sp, deepsec), `admin/scripts/review-hook.mjs` (written into each
project's pre-push hook) and the files it manages there (nginx include, `.mcp.json`,
`.review/`). `/admin-dev` is the working tree, as it should be.

On a box set up before this, once the commit that brings it is pushed:

```bash
sudo install -o root -g root -m 0755 /opt/project/admin/ops/admin-ctl /usr/local/bin/admin-ctl
sudo admin-ctl deploy
```

If the release doesn't start, back to the checkout's own server and build:
`rm ~genie/admin-release/current && sudo systemctl restart admin.service`
(`serve` falls back), or undo the drop-in:
`sudo rm /etc/systemd/system/admin.service.d/10-admin-release.conf && sudo systemctl daemon-reload && sudo systemctl restart admin.service`.

## Test in Docker

```bash
./deploy/test-docker.sh
```

Requires a Docker daemon with cgroup v2 (the script runs a **privileged**
systemd container so `systemctl enable --now` behaves like a real box). It
copies the current working tree in as `SOURCE_DIR` (so it tests *your* code, not
GitHub), runs the installer, and checks:

- `postgresql`, `nginx`, `admin.service`, `genie-stats.service` are `active`
- `GET /` → 302, `GET /admin/login` → 200 (from the `next start` prod build)
- `/run/genie/stats.jsonl` is being written

`test-docker.sh` sets `PUBLIC_HOST`, so the setup wizard is skipped in CI.

The container is left running as `genie-install-test` for inspection
(`docker exec -it genie-install-test bash`). Set `INSTALL_CODE_SERVER=1` to also
exercise the code-server install.

### Verified

A full clean run provisions PostgreSQL 17.11, Node v20.20.2, applies all Drizzle
migrations (7 tables), and brings every service up with the HTTP checks passing.

> **Note:** the Playwright Chromium *binary* download needs outbound access to
> the Playwright CDN. In a network-restricted sandbox that step warns and is
> skipped (non-fatal); rerun it later with
> `cd /opt/project/tools && node node_modules/playwright-core/cli.js install chromium`.

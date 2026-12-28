# deploy/ — replicate the Genie server on a fresh Ubuntu 24.04 box

Reproduces the reference server documented in the top-level [`README.md`](../README.md):
Node 24 (>= 24.22.1), PostgreSQL 17 (PGDG), nginx, tmux, the Claude Code CLI, the **admin**
Next.js dashboard (systemd: PROD at `/admin` on :3002 and an on-demand DEV at
`/admin-dev` on :3003, both through `admin/server.mjs`, behind nginx :3000), the
`genie-stats` publisher, and (optionally) code-server.

## Files

| File | What it does |
|------|--------------|
| `install.sh` | The installer. Idempotent — safe to re-run. Detaches itself from an SSH session (see "Running the installer"). |
| `setup-server.mjs` | First-boot wizard on :3000 `/setup`; captures the public host (no domain is hardcoded) so `install.sh` bakes it into the units + nginx. `/setup/status` says where the install is. |
| `test-docker.sh` | Builds a systemd-enabled Ubuntu 24.04 container and runs `install.sh` against it, then verifies HTTP + services. |
| `tests/` | `install.sh`'s run control and `setup-server.mjs` in a sandbox, no root (see "Tests"). |
| `code-server.sh` | VS Code in the browser at `/vscode/`, behind the admin login. Run by `install.sh`; on its own on a box installed without it (idempotent). |
| `box-guard.sh` | The admin keeps running when the box runs out of memory (see below). Run by `install.sh`; on its own too. |
| `nginx-real-ip.sh` | On a box installed before 2026-12-25: the admin's nginx site believes X-Forwarded-For only from the proxy in front, and sets X-Forwarded-Host (see below). Run by the Genie manager's upgrade; on its own too. |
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
`RUN_MIGRATIONS`, `TRUSTED_PROXIES` (the proxy in front of nginx whose X-Forwarded-For it believes: by default the
admin's site's own list on a re-run, else the cloud's ingress, 10.107.3.66; `none` when nothing is in front).

After it finishes, edit `/opt/project/.mcp.json` and replace
`REPLACE_WITH_GENIE_VPS_TOKEN` with the server's real Genie API token.

## Running the installer: what a caller may rely on

On 2026-12-18 the Genie manager ran `install.sh` in the foreground of an SSH session, piped into `sudo tee`. It
waited for the host to be confirmed on the setup page; the session closed; once the host was confirmed the
installer died on its next line (SIGHUP/SIGPIPE), marked nothing as failed (its handler was an ERR trap), left the
setup page running on :3001 so a re-run couldn't start its own, and had already deleted the admin password typed in
the form. What holds now:

**Detached run.** Started from a login session (an SSH session or a console: its cgroup is a `session-N.scope`), as
root, `install.sh` starts itself again as the transient system service `genie-install` (`systemd-run --collect`;
`setsid nohup` on a box without systemd) and the command you ran only prints that run's log as it grows, then exits
with the install's exit code. So `sudo SOURCE_DIR=… bash install.sh | sudo tee /var/log/genie-local-install.log`
prints the same lines and ends with the same status as before, but a closed session, a dead pipe or a killed `tee`
ends only the printing: the install goes on. **Ctrl-C** still stops the install (it marks where on the setup page);
a second Ctrl-C leaves it stopping on its own. Not detached: `INSTALL_FOREGROUND=1`, a run that is a service
already (your own `systemd-run`), cron, `docker exec` (`test-docker.sh`), a script piped into bash. The caller's
settings (the env vars listed in `PASS_VARS` in `install.sh`, when set) reach the detached run through a file
(0600, in `/run/genie-install`, 0700) that the run reads and removes as it starts: never through the unit's
`Environment=` or command line, which `systemctl show` gives any local user. In the foreground, the installer
writes its log through `tee -p`, which keeps writing the file when the pipe to the caller is gone, so a dead pipe
can't kill it (a hang-up still can, and is reported).

**Where things are.**

| | |
|---|---|
| `/var/log/genie-install.log` (`INSTALL_LOG`, 0600) | Every run's output, appended, detached or not. Follow it: `sudo tail -f /var/log/genie-install.log`. |
| `/run/genie-install/installer.pid` | `<pid> <start time>` of the run in progress (a pid file left by a dead run doesn't count). |
| `/run/genie-install/exit` | `<pid> <exit code>` of the last run that ended, written as it ends. |
| `systemctl status genie-install` | The detached run, while it runs (the unit is gone after). |
| `GET /setup/status` (the box's public URL) | Where the install is, while the setup page runs (below). |

**Re-runs.** A run while another one runs doesn't start a second: from a login session it follows the running one
from its first line and returns its exit code (so the same command again, after a lost session, picks up where you
were); otherwise it refuses. A setup page an earlier run left is stopped (found by its pid file, or as node running
`setup-server.mjs` on the port); anything else on `SETUP_PORT` is left alone and the installer stops, naming it. A
host confirmed on the setup page by an earlier run is **resumed** with the admin login chosen with it: nobody is
asked again. The chosen password stays in `$SETUP_DIR/admin-pass` (0600, root's, in a 0700 folder) until
`admin/.env.local` holds it, then goes; a successful run removes the setup folder. A run without `PUBLIC_HOST` on a
box already installed keeps the host `admin.service` was installed for (no setup page; `PUBLIC_HOST=<host>`
changes it), and a run without the setup page turns off an earlier run's `genie-setup` nginx site and removes the
setup code. On a finished box a re-run keeps the host, the admin's site and `admin/.env.local` as they are (it
re-applies the units and rebuilds, as it always did).

**`/setup/status`** (JSON) is the thing to poll, for the page and for a machine:

```json
{ "state": "installing", "current": "build", "ready": false, "host": "box.example.com",
  "message": "Installing: Build admin (production).",
  "stages": [{ "key": "host", "label": "Confirm public host", "state": "done" }, …],
  "installer": { "running": true, "basis": "pid", "detail": null, "lastProgressAt": "2026-12-18T22:10:02.000Z" },
  "log": "/var/log/genie-install.log", "rerun": "sudo SOURCE_DIR=… bash …/deploy/install.sh" }
```

`state` is one of `awaiting-host` (waiting for the host to be confirmed on the page), `installing`, `ready`,
`failed` (`current` is the stage, `installer.detail` how it ended: `exit 129 (SIGHUP) during: Ensuring user
'genie'`), `stopped` (the installer is gone without a word: a kill -9, a reboot). A stage is `pending`, `running`,
`done`, `failed` or `stopped`. The installer counts as gone when its pid (`$SETUP_DIR/installer.pid`, with its start
time) no longer runs. After `ready`, nginx serves `/admin` at the root within seconds: `/setup/status` then answers
404 and `GET /admin/login` 200, which is the final word. A **503** from `/setup/status` (or the root) means the
setup page isn't running: nginx says what to do in plain text. The page itself carries the same state in
`<body data-state="…">`; its "Admin is ready" banner is in the HTML only once it is true.

**The setup page's lifetime.** It stops with the install when the host was never confirmed (nobody is watching).
Once the host is confirmed, a failed install leaves it up showing where it broke, that the installer isn't running,
the command to run it again and where the log is; it ends by itself `SETUP_LINGER_SEC` (3600) after its installer
is gone (a minute after `ready`), and a re-run stops it at once. Meanwhile it refuses a host confirmation nobody
would act on.

**The self-check.** A run that starts the services ends by checking what a browser needs beyond the pages
(2026-12-18: a fresh box's `admin.service` ran a bare `next start`, which serves the pages but never answers a
WebSocket, so the terminals hung on "Still connecting…"; its nginx site also lacked `client_max_body_size 100m`,
so uploads over 1 MB got 413). The installer now writes `admin.service` as `admin/ops/admin.service` has it
(`NODE_ENV=production`, `ExecStart=/usr/local/bin/admin-ctl serve`; `node admin/server.mjs` where admin-ctl isn't
installed), `admin-dev.service` through `server.mjs` too, and the site with the 100 MB limit. The checks:
`admin.service` must start `admin-ctl serve` or `server.mjs`; a terminal's handshake to `127.0.0.1:3002/admin/pty` without a session must get 401 within 5 s with
the box's host as its Origin and 403 with another site's (`server.mjs` checks the Origin, then the session: no
secret is needed); nginx must have `ft-admin` and neither `default` nor `genie-setup` on, `nginx -t` must pass with
no "conflicting server name" on :3000, and the same handshake through `127.0.0.1:3000` with the public `Host` must
get 401. Any of these failing ends the install with exit 1 and one plain sentence (`ERROR: …`, and on the setup
page, as the `selfcheck` stage's failure: `installer.detail`). With the setup page, the admin's half runs before
the hand-over and shows on the page; nginx's runs after it, when the admin's site holds :3000, and fails in the log
and the exit code only. The manager's `health_check` can run the same three `curl`s (`test-docker.sh` has them).

**For the Genie manager's recipe** (its fix is the manager's): launch the installer and return; don't hold an SSH
session open through the wait for a person. Either keep today's command (it now detaches by itself; if the session
drops, running the same command again follows the run in progress and returns its exit code) or start it detached
yourself (`systemd-run --unit=… --collect bash install.sh`, which then runs in the foreground of that unit and logs
to `/var/log/genie-install.log`). Then poll `GET /setup/status` (`state`), or over SSH `systemctl is-active
genie-install` / `cat /run/genie-install/exit`. While `genie-install` is active, don't delete or re-clone
`SOURCE_DIR` (the run copies it after the host is confirmed) and don't take the upgrade path (it would run beside
the install). Don't `tee` into `/var/log/genie-install.log`: the installer writes it itself. Its upgrade path
skips `install.sh`, so a box installed before 2026-12-18 keeps a bare `next start` until it gets admin-ctl's drop-in
(`/etc/systemd/system/admin.service.d/10-admin-release.conf`, `ExecStart=` then `ExecStart=/usr/local/bin/admin-ctl
serve`, written by its first `admin-ctl deploy`): the upgrade path should write it and restart the admin.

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

## nginx on a box installed before 2026-12-25

`install.sh` writes the admin's site with `set_real_ip_from` naming only the proxy in front (`TRUSTED_PROXIES`)
and with `proxy_set_header X-Forwarded-Host $host;`. A box installed before then keeps
`set_real_ip_from 10.0.0.0/8;` (any host on the private network can choose the address the admin sees) and passes
a client's own X-Forwarded-Host on, and the Genie manager's upgrade never runs `install.sh`. It runs
`deploy/nginx-real-ip.sh` instead, which is idempotent and can also be run by hand:

```bash
sudo /opt/project/deploy/nginx-real-ip.sh
sudo TRUSTED_PROXIES=10.107.3.66 /opt/project/deploy/nginx-real-ip.sh   # name the proxy yourself
```

A given `TRUSTED_PROXIES` wins, as in `install.sh`: it replaces 10.0.0.0/8 or the site's own list, so the same
command puts right a wrong narrowing. A site that says `# TRUSTED_PROXIES=none`, or has no `set_real_ip_from`, is
left as it is, given or not. With none given, a site that names a list of its own is left as it is too, and one
with 10.0.0.0/8 makes it watch the established connections to :3000 for about 20 s (`ss`), leaving out loopback
and the box's own addresses. When they all come from one address inside 10.0.0.0/8, it believes that one only. When it sees nobody, more than one address, or one outside 10.0.0.0/8, it leaves the site
as it is and prints a WARNING with what it saw and the command above. It never guesses: believing the wrong
address makes every visitor look like that one. It also adds X-Forwarded-Host after the server-level Host line
when it is missing, and removes a second one at that level. Only when the site changed does it copy it to
`ft-admin.bak-<time>`, run `nginx -t` and reload nginx. A site `nginx -t` refuses is put back as it was, without a
reload, and the script ends with 1. It takes its checks and the lines it writes from `install.sh` (sourced), so
the two agree.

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

## Tests

```bash
bash deploy/tests/install.test.sh          # ~1 min, no root
bash deploy/tests/nginx-real-ip.test.sh    # a few seconds, no root
node --test deploy/tests/setup-server.test.mjs
```

`nginx-real-ip.test.sh` runs `nginx-real-ip.sh` against copies of a real admin site (`tests/fixtures/ft-admin`,
and that site as it was before its fix), with nginx, systemctl, ss and ip stubbed.

`install.test.sh` sources `install.sh` for its functions (it returns before its first step when sourced) and runs
them as its main flow does, in a temp folder (`SETUP_DIR`, `NGINX_DIR`, the state folder, the log), with nginx and
systemctl stubbed and the real `setup-server.mjs` on a free port: a HUP while waiting for the host and after it, an
error, a dead pipe, a setup page left behind (with and without its pid file), another program on the port, a second
installer, the resume, the password's lifetime, the nginx sites, a re-run on an installed box; and the detached run
for real with `systemd-run --user` and with `setsid`, around a stand-in installer (settings with quotes and `$`,
secrets absent from the unit's properties, the caller's pipe closed, the caller hung up on, a second caller, Ctrl-C).
What only a fresh server shows: root and the system's systemd (a system unit, its `systemctl show` read by another
user), an SSH session's cgroup, a real nginx (the 503 fallback), apt, PostgreSQL, the whole install.

## Test in Docker

```bash
./deploy/test-docker.sh
```

Requires a Docker daemon with cgroup v2 (the script runs a **privileged**
systemd container so `systemctl enable --now` behaves like a real box). It
copies the current working tree in as `SOURCE_DIR` (so it tests *your* code, not
GitHub), runs the installer, and checks:

- `postgresql`, `nginx`, `admin.service`, `genie-stats.service` are `active`
- `GET /` → 302, `GET /admin/login` → 200 (the prod build, served by `server.mjs`)
- `admin.service` starts `admin-ctl serve` or `server.mjs`; the terminals' socket answers 401 without a session
  (on :3002 and through nginx) and 403 from another origin; only `ft-admin` is enabled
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

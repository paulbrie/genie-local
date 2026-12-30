#!/usr/bin/env bash
#
# install.sh — Replicate the Genie server setup on a fresh Ubuntu 24.04 machine.
#
# Provisions a Genie Local server as documented in README.md:
#   Node 24 · PostgreSQL 17 · nginx · tmux · Claude Code CLI · the admin
#   Next.js dashboard (systemd: PROD at /admin on :3002 and an on-demand DEV at
#   /admin-dev on :3003, both admin/server.mjs — Next plus the terminals', boards'
#   and browser bridge's WebSockets — behind nginx :3000),
#   the genie-stats publisher, and (optional) code-server (deploy/code-server.sh).
#
# Idempotent: safe to re-run. Every step checks current state first. A re-run picks up a host (and admin login)
# already confirmed on the setup page by an earlier run, and on an installed box the host it was installed for.
#
# Usage:
#   sudo ./deploy/install.sh                 # clone from GitHub, generate secrets
#   sudo SOURCE_DIR=/path/to/repo ./deploy/install.sh   # copy a local tree instead of git clone
#
# Started from a login session (SSH, a console), it runs detached as the transient service genie-install
# (systemd-run) and the command only follows its log, returning its exit code: a closed session or a dead pipe
# no longer stops the install, Ctrl-C still does. The log is always in $INSTALL_LOG. See "Detached run" below
# and deploy/README.md for what a caller may rely on.
#
# Configure via environment variables (all optional — sane defaults below):
#   GENIE_USER          Unix user that owns/runs everything      (default: genie)
#   REPO_URL            Git repo to clone if no SOURCE_DIR        (default: https://github.com/paulbrie/genie-local.git)
#   SOURCE_DIR          Copy this local tree instead of cloning   (default: unset)
#   INSTALL_DIR         Where the tree lives                      (default: /opt/project)
#   PUBLIC_HOST         Public hostname for nginx/APP_PUBLIC_HOSTS. If unset, an
#                       interactive setup UI is served at the domain root: it
#                       collects the host from the URL you open, then streams
#                       live install progress until admin is ready. Nothing is
#                       hardcoded.
#   DB_NAME / DB_USER / DB_PASSWORD   Postgres db/role/password   (password: generated if unset)
#   ADMIN_USER / ADMIN_PASSWORD       Dashboard login            (password: generated if unset)
#   GENIE_API_URL       Base URL of a Genie manager, e.g. https://genie.example.com
#                       (default: unset → no genie-* MCP servers in .mcp.json)
#   GENIE_VPS_TOKEN     Bearer token for the genie-* MCP servers  (default: placeholder)
#   INSTALL_CODE_SERVER=1   Also install, start and route code-server at /vscode/ (default: 1)
#   CODE_SERVER_PORT        code-server's localhost port          (default: 13337)
#   START_SERVICES=1        Enable + start systemd units          (default: 1)
#   RUN_MIGRATIONS=1        Run drizzle migrations                (default: 1)
#   TRUSTED_PROXIES     The proxy in front of nginx, whose X-Forwarded-For it believes (set_real_ip_from): addresses
#                       or ranges, spaces or commas; "none" when nothing is in front (default: the admin's site's own
#                       list on a re-run, else 10.107.3.66, the cloud's ingress; see "nginx: the proxy it believes")
#   INSTALL_FOREGROUND=1    Run in this session instead of detached (default: 0)
#   INSTALL_LOG             The installer's own log               (default: /var/log/genie-install.log, 0600)
#   SETUP_DIR               The setup page's state                (default: /tmp/genie-setup, 0700)
#   SETUP_LINGER_SEC        How long a setup page stays up after a failed install (default: 3600)
#
set -euo pipefail

# ---------------------------------------------------------------------------
# Output
# ---------------------------------------------------------------------------
LAST_STEP=""        # the last "==>" step, named when the install fails
log()  { LAST_STEP="$*"; printf '\033[1;34m==>\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m  ✓\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m  !\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

# Directory this script lives in (so we can find vendor/), and the script itself (to re-run it detached; empty
# when it was piped into bash, which then runs it in the foreground).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SELF="$SCRIPT_DIR/$(basename "${BASH_SOURCE[0]}")"
[[ -f "$SELF" ]] || SELF=""

# ---------------------------------------------------------------------------
# Detached run
# ---------------------------------------------------------------------------
# On 2026-12-18 the manager ran this in the foreground of an SSH session, piped into `sudo tee`. It waited for a
# person to confirm the host on the setup page; the session closed meanwhile; when the host was confirmed, the next
# line it wrote killed it (SIGHUP/SIGPIPE), the setup page showed "pending" for ever and held its port. Now:
#
#   - Started from a login session (its cgroup is a session-N.scope: SSH, a console), it starts itself again as the
#     transient system service $INSTALL_UNIT (systemd-run; `setsid nohup` on a box without systemd), and this
#     process only follows that run's log and returns its exit code. `sudo bash install.sh | sudo tee x.log` prints
#     the same lines and ends with the same status as before, but losing the session, the pipe or the tee loses
#     only the follower. Ctrl-C in the follower stops the install (it marks where on the setup page); a second
#     Ctrl-C leaves it stopping on its own. INSTALL_FOREGROUND=1 runs it in place. Not detached either: a run that
#     is a service already (systemd-run by its caller), cron, docker exec (deploy/test-docker.sh), a piped script.
#   - Started while another install runs (a re-run after a lost session), it follows that one from its start
#     instead of starting a second, and returns its exit code. That run keeps its own settings.
#   - The caller's settings reach the detached run in a file (0600, in a root-only folder, removed by the run as it
#     starts), never in the unit's properties or its command line: `systemctl show` gives any local user a unit's
#     Environment= and ExecStart=, and the passwords and the token are among them. Passed on, when set: PASS_VARS.
#   - Its output goes to $INSTALL_LOG (0600). Its pid is in $INSTALL_STATE_DIR/installer.pid ("<pid> <start
#     time>"), its exit code at the end in $INSTALL_STATE_DIR/exit ("<pid> <code>"), where its follower reads it.
PASS_VARS=(GENIE_USER REPO_URL SOURCE_DIR INSTALL_DIR PUBLIC_HOST SETUP_PORT_PUBLIC SETUP_PORT SETUP_DIR
  DB_NAME DB_USER DB_PASSWORD ADMIN_USER ADMIN_PASSWORD START_DEV GENIE_API_URL GENIE_VPS_TOKEN PG_MAJOR
  INSTALL_CODE_SERVER CODE_SERVER_PORT START_SERVICES RUN_MIGRATIONS INSTALL_OOMD GUARD_DOCKER GUARD_LIVE TRUSTED_PROXIES
  INSTALL_LOG INSTALL_STATE_DIR INSTALL_UNIT INSTALL_SYSTEMD_USER NGINX_DIR ADMIN_UNIT_FILE SETUP_LINGER_SEC SETUP_WAIT_SEC
  HOME LANG LC_ALL http_proxy https_proxy no_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY)

# The detached run's first step: the caller's settings, from the file the caller wrote (root's own, not writable by
# anyone else: it is sourced as code), which then goes.
load_detached_env() {
  local file="$1"
  if [[ ! -f "$file" || -L "$file" || ! -O "$file" || -n "$(find "$file" -perm /022 2>/dev/null)" ]]; then
    printf 'install.sh --detached: %s is not a settings file of this user'"'"'s own.\n' "$file" >&2
    exit 2
  fi
  # shellcheck source=/dev/null
  . "$file"
  rm -f "$file"
  DETACHED_RUN=1
}
DETACHED_RUN=""
if [[ "${1:-}" == "--detached" ]]; then load_detached_env "${2:-}"; fi

INSTALL_LOG="${INSTALL_LOG:-/var/log/genie-install.log}"
INSTALL_STATE_DIR="${INSTALL_STATE_DIR:-/run/genie-install}"
INSTALL_UNIT="${INSTALL_UNIT:-genie-install}"
INSTALL_FOREGROUND="${INSTALL_FOREGROUND:-0}"
INSTALL_DETACH_VIA="${INSTALL_DETACH_VIA:-auto}"   # auto | systemd | setsid (deploy/tests)
# INSTALL_SYSTEMD_USER=1: the user's systemd instead of the system's, for deploy/tests only.
if [[ "${INSTALL_SYSTEMD_USER:-0}" == 1 ]]; then
  SYSTEMCTL=(systemctl --user); SYSTEMD_RUN=(systemd-run --user)
else
  SYSTEMCTL=(systemctl); SYSTEMD_RUN=(systemd-run)
fi

# The process's start time (clock ticks after boot, field 22 of /proc/<pid>/stat). A pid file holds "<pid>
# <start>", so a pid the kernel has since given to another process never passes for ours. A zombie is gone.
proc_start() {
  local stat f
  stat="$(cat "/proc/$1/stat" 2>/dev/null)" || return 1
  read -ra f <<< "${stat##*) }"
  [[ "${f[0]:-}" != Z && -n "${f[19]:-}" ]] || return 1
  printf '%s\n' "${f[19]}"
}
write_pidfile() {   # write_pidfile <file> <pid>
  local start
  start="$(proc_start "$2")" || return 1
  ( umask 077; printf '%s %s\n' "$2" "$start" > "$1.$$" ) && mv -f "$1.$$" "$1"
}
pidfile_pid() {     # pidfile_pid <file>: the pid it names while that very process runs; fails otherwise
  local pid="" start=""
  { read -r pid start < "$1"; } 2>/dev/null || return 1
  [[ "$pid" =~ ^[0-9]+$ && -n "$start" && "$(proc_start "$pid")" == "$start" ]] || return 1
  printf '%s\n' "$pid"
}

# Detach only from what can end under us: a login session's scope. A box without systemd: a terminal or a pipe.
in_login_session() { grep -qE '/session-[^/]*\.scope$' /proc/self/cgroup 2>/dev/null; }
detach_via() {      # prints systemd | setsid
  if [[ "$INSTALL_DETACH_VIA" != auto ]]; then printf '%s\n' "$INSTALL_DETACH_VIA"; return; fi
  if [[ -d /run/systemd/system ]] && command -v systemd-run >/dev/null; then echo systemd; else echo setsid; fi
}
should_detach() {
  [[ "$INSTALL_FOREGROUND" != 1 && -n "$SELF" && "$(id -u)" == 0 ]] || return 1
  if [[ "$(detach_via)" == systemd ]]; then in_login_session; else [[ -t 0 || -t 1 || -p /dev/stdout ]]; fi
}

write_env_file() {  # write_env_file <file>: the settings this process was given, for the detached run
  local v
  ( umask 077
    { echo "# deploy/install.sh: settings for the detached run, which reads and removes this file as it starts."
      for v in "${PASS_VARS[@]}"; do
        if [[ -v "$v" ]]; then printf 'export %s=%q\n' "$v" "${!v}"; fi
      done
    } > "$1" )
}

# Stop a run: systemd's stop signal to the whole unit (npm, a build: the installer's trap runs once they're gone),
# or to the process group setsid gave it, or to the one process.
stop_install() {    # stop_install <pid>
  if [[ "$(cat "$INSTALL_STATE_DIR/mode" 2>/dev/null)" == systemd ]] \
     && "${SYSTEMCTL[@]}" kill --signal=TERM "$INSTALL_UNIT.service" 2>/dev/null; then return 0; fi
  kill -TERM -- "-$1" 2>/dev/null || kill -TERM "$1" 2>/dev/null || true
}

# The follower's signals, set before the run is started: Ctrl-C (even one pressed while the run starts) stops the
# run; a hang-up or a TERM only ends the follower.
follower_traps() {
  FOLLOW_INT=0
  trap 'FOLLOW_INT=1' INT
  trap 'exit 129' HUP
  trap 'exit 143' TERM
}
# Print a run's log from <offset> until the run ends, and return its exit code. After a Ctrl-C it goes on printing
# what the run says as it stops; a second one leaves it stopping on its own.
follow_install() {  # follow_install <pid> <offset>
  local pid="$1" from="$2" rc stopping=0 epid="" code=""
  [[ "${FOLLOW_INT:-}" =~ ^[01]$ ]] || follower_traps
  while :; do
    if [[ "$FOLLOW_INT" == 1 ]]; then
      FOLLOW_INT=0
      if (( stopping )); then printf '\n==> Not following any more; the install is stopping on its own (log: %s).\n' "$INSTALL_LOG"; exit 130; fi
      stopping=1
      printf '\n==> Ctrl-C: stopping the install (it marks where it stopped, then ends). Ctrl-C again to stop watching.\n'
      stop_install "$pid"
      from="$(stat -c %s "$INSTALL_LOG")"
    fi
    rc=0; tail -c "+$((from + 1))" --pid="$pid" -f "$INSTALL_LOG" || rc=$?
    [[ "$FOLLOW_INT" == 1 ]] && continue
    # tail ended on a signal of its own while the run goes on: nothing to print to any more (a closed pipe).
    if (( rc >= 128 )) && kill -0 "$pid" 2>/dev/null; then exit "$rc"; fi
    break
  done
  trap - INT HUP TERM
  { read -r epid code < "$INSTALL_STATE_DIR/exit"; } 2>/dev/null || true
  if [[ "$epid" == "$pid" && "$code" =~ ^[0-9]+$ ]]; then return "$code"; fi
  printf 'ERROR: the install (pid %s) ended without recording its exit code (killed?): see %s\n' "$pid" "$INSTALL_LOG" >&2
  return 1
}

run_detached() {
  local pid="" offset env via i
  follower_traps
  ( umask 077; mkdir -p "$INSTALL_STATE_DIR" ); chmod 0700 "$INSTALL_STATE_DIR"
  ( umask 077; : >> "$INSTALL_LOG" )
  if pid="$(pidfile_pid "$INSTALL_STATE_DIR/installer.pid")"; then
    log "An install is already running (pid $pid): following it instead of starting another (it keeps its own settings)."
    offset="$(cat "$INSTALL_STATE_DIR/log-offset" 2>/dev/null || echo 0)"
    follow_install "$pid" "${offset:-0}"; return
  fi
  offset="$(stat -c %s "$INSTALL_LOG")"
  printf '%s\n' "$offset" > "$INSTALL_STATE_DIR/log-offset"
  rm -f "$INSTALL_STATE_DIR/exit" "$INSTALL_STATE_DIR/installer.pid"
  env="$INSTALL_STATE_DIR/env"
  write_env_file "$env"
  via="$(detach_via)"
  printf '%s\n' "$via" > "$INSTALL_STATE_DIR/mode"
  if [[ "$via" == systemd ]]; then
    "${SYSTEMCTL[@]}" reset-failed "$INSTALL_UNIT.service" >/dev/null 2>&1 || true
    if ! "${SYSTEMD_RUN[@]}" --unit="$INSTALL_UNIT" --collect --quiet --service-type=exec \
           --description="Genie Local install (deploy/install.sh)" --working-directory="$PWD" \
           /bin/bash "$SELF" --detached "$env"; then
      rm -f "$env"
      die "couldn't start the install as $INSTALL_UNIT.service (systemctl status $INSTALL_UNIT); INSTALL_FOREGROUND=1 runs it in this session."
    fi
  else
    setsid nohup /bin/bash "$SELF" --detached "$env" </dev/null >>"$INSTALL_LOG" 2>&1 &
  fi
  for i in $(seq 1 150); do
    pid="$(pidfile_pid "$INSTALL_STATE_DIR/installer.pid")" && break
    [[ -s "$INSTALL_STATE_DIR/exit" ]] && break   # it ended already
    sleep 0.1 || true                              # a Ctrl-C here is for follow_install
  done
  if [[ -z "$pid" ]]; then
    { read -r pid _ < "$INSTALL_STATE_DIR/exit"; } 2>/dev/null || true
    [[ -n "$pid" ]] || { rm -f "$env"; tail -c "+$((offset + 1))" "$INSTALL_LOG" >&2 || true; die "the detached install didn't start (log: $INSTALL_LOG)."; }
  fi
  log "Installing in the background ($([[ "$via" == systemd ]] && echo "service $INSTALL_UNIT" || echo "its own session"), pid $pid): closing this session or this pipe doesn't stop it, Ctrl-C does."
  log "  Log: $INSTALL_LOG  ·  progress: /setup/status on the setup page  ·  exit code, at the end: $INSTALL_STATE_DIR/exit"
  follow_install "$pid" "$offset"
}

if [[ -n "$DETACHED_RUN" ]]; then
  ( umask 077; : >> "$INSTALL_LOG" )
  exec >>"$INSTALL_LOG" 2>&1 </dev/null
  [[ -n "${HOME:-}" ]] || export HOME=/root
elif [[ "${BASH_SOURCE[0]}" == "$0" ]] && should_detach; then
  run_detached
  exit $?
fi

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------
GENIE_USER="${GENIE_USER:-genie}"
REPO_URL="${REPO_URL:-https://github.com/paulbrie/genie-local.git}"
SOURCE_DIR="${SOURCE_DIR:-}"
INSTALL_DIR="${INSTALL_DIR:-/opt/project}"
# No default: the setup wizard (below) collects it from the URL the operator
# opens, unless PUBLIC_HOST is provided here for a non-interactive install.
PUBLIC_HOST="${PUBLIC_HOST:-}"
# The public/exposed port nginx listens on (the edge routes the domain here), and
# the internal port the setup UI runs on (nginx proxies the domain root -> it
# during install; the app then takes over). 3001 is otherwise unused.
SETUP_PORT_PUBLIC="${SETUP_PORT_PUBLIC:-3000}"
SETUP_PORT="${SETUP_PORT:-3001}"
# Where install.sh publishes live progress the setup UI streams to the browser, and keeps what the setup page
# collected (root-only, 0700) until the run that uses it has succeeded: a re-run resumes from it.
SETUP_DIR="${SETUP_DIR:-/tmp/genie-setup}"
SETUP_PROGRESS="$SETUP_DIR/progress"
HOST_FILE="$SETUP_DIR/host"
ADMIN_USER_FILE="$SETUP_DIR/admin-user"
ADMIN_PASS_FILE="$SETUP_DIR/admin-pass"     # kept until admin/.env.local holds it (section 8)
DEV_FILE="$SETUP_DIR/start-dev"
INSTALLER_PID_FILE="$SETUP_DIR/installer.pid"   # the setup page's way to tell the installer is gone
WIZ_PID_FILE="$SETUP_DIR/wizard.pid"            # the setup page's own, for the next run to stop it
WIZ_UNIT="genie-setup-server"                   # its unit, where systemd runs it
# How long to wait for the host to be confirmed, and how long a setup page outlives a failed install.
SETUP_WAIT_SEC="${SETUP_WAIT_SEC:-3600}"
SETUP_LINGER_SEC="${SETUP_LINGER_SEC:-3600}"
# The one-time setup code is also saved here (root-only) for easy lookup.
SETUP_CODE_FILE="$INSTALL_DIR/setup-code.txt"
SETUP_UI=0          # set to 1 when the interactive setup UI is running
WIZ_PID=""          # setup-server pid (when SETUP_UI=1)
RESUMED=0           # set to 1 when an earlier run's confirmed host is picked up
HANDED_OVER=0       # set to 1 once nginx serves the admin in place of the setup page
FAIL_REASON=""      # a failure's plain sentence, for the log and the setup page (else its exit code and step)
# What to run again after a failure, as the setup page and the log say it.
RERUN_CMD="sudo ${SOURCE_DIR:+SOURCE_DIR=$SOURCE_DIR }bash ${SELF:-deploy/install.sh}"
NGINX_DIR="${NGINX_DIR:-/etc/nginx}"
ADMIN_UNIT_FILE="${ADMIN_UNIT_FILE:-/etc/systemd/system/admin.service}"

DB_NAME="${DB_NAME:-admin_dashboard}"
DB_USER="${DB_USER:-admin_app}"
DB_PASSWORD="${DB_PASSWORD:-}"

# Given by the caller, or only defaulted? (A run without the setup page takes what an earlier run's setup page
# collected for what it wasn't given.)
ADMIN_USER_GIVEN="${ADMIN_USER:+1}"
START_DEV_GIVEN="${START_DEV:+1}"
ADMIN_USER="${ADMIN_USER:-admin}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"
# Run the on-demand dev instance (/admin-dev) as a persistent daemon (start now
# + enable on boot)? Off by default (stays on-demand via admin-ctl). The setup
# UI can turn this on; unattended installs can set START_DEV=1.
START_DEV="${START_DEV:-0}"

GENIE_API_URL="${GENIE_API_URL:-}"; GENIE_API_URL="${GENIE_API_URL%/}"
GENIE_VPS_TOKEN="${GENIE_VPS_TOKEN:-REPLACE_WITH_GENIE_VPS_TOKEN}"

PG_MAJOR="${PG_MAJOR:-17}"   # from the PGDG apt repo
INSTALL_CODE_SERVER="${INSTALL_CODE_SERVER:-1}"
CODE_SERVER_PORT="${CODE_SERVER_PORT:-13337}"   # localhost-only; nginx serves it at /vscode/
START_SERVICES="${START_SERVICES:-1}"
RUN_MIGRATIONS="${RUN_MIGRATIONS:-1}"

NODE_MAJOR=24
# First patched 24.x of the Node.js October 2026 security releases
# (https://nodejs.org/en/blog/vulnerability/october-2026-security-releases).
# A node below it, or on another line (EOL 20.x), is replaced on (re-)run.
NODE_MIN=24.22.1

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
# Run a command as the genie user, from a given cwd. sudo logs its whole command line (auth.log, the journal): no
# secret in it, ever. A secret goes on stdin (migrate_db, set_db_role).
as_genie() {
  local dir="$1"; shift
  sudo -u "$GENIE_USER" -H bash -lc "cd '$dir' && $*"
}
# A string as an SQL literal, E'...' with its backslashes and quotes doubled: one meaning whatever
# standard_conforming_strings says. (printf and $(...) are bash's own: nothing reaches a command line.)
sql_literal() { local v="${1//\\/\\\\}"; v="${v//\'/\'\'}"; printf "E'%s'" "$v"; }
# The database's role, with its password: the SQL to psql on stdin, not on sudo's command line.
set_db_role() {           # set_db_role alter|create
  local verb="CREATE ROLE $DB_USER LOGIN"
  if [[ "$1" == alter ]]; then verb="ALTER ROLE $DB_USER WITH LOGIN"; fi
  printf '%s PASSWORD %s;\n' "$verb" "$(sql_literal "$DB_PASSWORD")" | sudo -u postgres psql -X -v ON_ERROR_STOP=1 >/dev/null
}
# drizzle-kit doesn't load .env.local, so DATABASE_URL is given: on stdin, read in genie's shell (it holds the password).
migrate_db() {            # migrate_db <database URL>
  printf '%s\n' "$1" | as_genie "$INSTALL_DIR/admin" 'IFS= read -r DATABASE_URL && export DATABASE_URL && npm run db:migrate'
}

need_root() {
  if [[ "$(id -u)" -ne 0 ]]; then
    die "Run as root (use sudo)."
  fi
}

gen_secret() { openssl rand -hex 32; }
gen_pw()     { openssl rand -base64 18 | tr -d '/+=' | cut -c1-24; }

# Publish a stage state ("key|state") for the setup UI to stream to the browser.
# No-op unless the interactive UI is running. states: running | done | failed. One more key says how the run
# ended: "installer|done", or "installer|failed|<exit code, signal, and the step it was on>".
stage() {
  [[ "$SETUP_UI" == "1" && -d "$SETUP_DIR" ]] || return 0
  printf '%s|%s\n' "$1" "$2" >> "$SETUP_PROGRESS"
}
# The setup page's stages in the order this script goes through them (setup-server.mjs lists them the same way).
STAGE_ORDER=(host deps db migrate services build start selfcheck ready)
CURRENT_STAGE=""    # begun last
LAST_ENDED=""       # done last
begin_stage() { CURRENT_STAGE="$1"; stage "$1" running; }
end_stage()   { LAST_ENDED="$1"; stage "$1" done; }
# The stage a failure belongs to: the one under way, else the one after the last done (the steps between two
# stages, the genie user or the copy of the code after the host, count as the next one's).
failed_stage() {
  local s next=0
  if [[ -n "$CURRENT_STAGE" && "$CURRENT_STAGE" != "$LAST_ENDED" ]]; then printf '%s\n' "$CURRENT_STAGE"; return; fi
  if [[ -z "$LAST_ENDED" ]]; then printf '%s\n' "${STAGE_ORDER[0]}"; return; fi
  for s in "${STAGE_ORDER[@]}"; do
    if (( next )); then printf '%s\n' "$s"; return; fi
    if [[ "$s" == "$LAST_ENDED" ]]; then next=1; fi
  done
  printf '%s\n' "${STAGE_ORDER[-1]}"
}

# --- The setup page's folder ------------------------------------------------------------------------------------
valid_host() { [[ ${#1} -le 253 && "$1" =~ ^([A-Za-z0-9-]{1,63}\.)+[A-Za-z0-9-]{1,63}$ ]]; }   # setup-server's HOST_RE
# Trusted (resumed from, its pid files acted on) only as a real folder of root's that nobody else can write: /tmp.
setup_dir_trusted() {
  [[ -d "$SETUP_DIR" && ! -L "$SETUP_DIR" && -O "$SETUP_DIR" ]] || return 1
  [[ -z "$(find "$SETUP_DIR" -maxdepth 0 -perm /022 2>/dev/null)" ]]
}
confirmed_host() {  # the host confirmed on the setup page, when there is one to trust
  local h
  if ! setup_dir_trusted || [[ ! -s "$HOST_FILE" ]]; then return 1; fi
  h="$(tr -d '[:space:]' < "$HOST_FILE")"
  valid_host "$h" || return 1
  printf '%s\n' "$h"
}
# This run's setup folder: an earlier run's when the host was confirmed there (that run died: a closed session, a
# failed step), so nobody is asked again and the chosen login is still there; else a new one.
prepare_setup_dir() {
  RESUMED=0
  if [[ -e "$SETUP_DIR" || -L "$SETUP_DIR" ]] && ! setup_dir_trusted; then
    warn "$SETUP_DIR isn't root's own folder (its owner, its mode or a link): not using what it holds."
    rm -rf "$SETUP_DIR"
  fi
  if confirmed_host >/dev/null; then
    RESUMED=1
    chmod 0700 "$SETUP_DIR"
    if [[ -e "$ADMIN_PASS_FILE" ]]; then chmod 0600 "$ADMIN_PASS_FILE"; fi
    printf 'host|done\n' > "$SETUP_PROGRESS"   # the page shows this run from here, not the last one's failure
  else
    rm -rf "$SETUP_DIR"
    ( umask 077; mkdir -p "$SETUP_DIR" )
  fi
}
# The one-time code gating the setup form: the earlier run's when it left one (the person may hold a link with
# it), else a new one; root-only in $SETUP_CODE_FILE, where setup-server.mjs reads it too.
load_setup_token() {
  local t=""
  if [[ -f "$SETUP_CODE_FILE" && ! -L "$SETUP_CODE_FILE" ]]; then t="$(tr -d '[:space:]' < "$SETUP_CODE_FILE")"; fi
  [[ "$t" =~ ^[0-9a-f]{24}$ ]] || t="$(openssl rand -hex 12)"
  SETUP_TOKEN="$t"
  mkdir -p "$INSTALL_DIR"
  ( umask 077; printf '%s\n' "$SETUP_TOKEN" > "$SETUP_CODE_FILE" )
}
# What the setup page collected besides the host. With the page (ui) it decides; without (fill) it fills in only
# what this run wasn't given: a run with PUBLIC_HOST after one that died once the host was confirmed.
adopt_setup_values() {
  local u="" p="" d=""
  confirmed_host >/dev/null || return 0
  if [[ -s "$ADMIN_USER_FILE" ]]; then u="$(tr -d '[:space:]' < "$ADMIN_USER_FILE")"; fi
  if [[ -s "$ADMIN_PASS_FILE" ]]; then p="$(tr -d '\n' < "$ADMIN_PASS_FILE")"; fi
  if [[ -s "$DEV_FILE" ]]; then d="$(tr -dc 01 < "$DEV_FILE")"; fi
  if [[ "$1" == ui ]]; then
    if [[ -n "$u" ]]; then ADMIN_USER="$u"; fi
    if [[ -n "$p" ]]; then ADMIN_PASSWORD="$p"; fi
    if [[ -n "$d" ]]; then START_DEV="$d"; fi
  else
    if [[ -n "$u" && -z "$ADMIN_USER_GIVEN" ]]; then ADMIN_USER="$u"; fi
    if [[ -n "$p" && -z "$ADMIN_PASSWORD" ]]; then ADMIN_PASSWORD="$p"; ok "admin login: the one chosen on the setup page by an earlier run"; fi
    if [[ -n "$d" && -z "$START_DEV_GIVEN" ]]; then START_DEV="$d"; fi
  fi
}
# The host an installed box serves (admin.service's APP_PUBLIC_HOSTS): a re-run without PUBLIC_HOST keeps it,
# rather than taking the admin's site down for the setup page and waiting an hour for a person.
existing_public_host() {
  local h
  h="$(sed -n 's/^Environment=APP_PUBLIC_HOSTS=//p' "$ADMIN_UNIT_FILE" 2>/dev/null)" || return 1
  h="${h%%$'\n'*}"; h="${h%%[ ,]*}"
  valid_host "$h" || return 1
  printf '%s\n' "$h"
}

# --- The setup page (setup-server.mjs) -----------------------------------------------------------------------
# <pid> is a setup page: node running a setup-server.mjs (this installer's, or one an older installer started).
is_setup_server() {
  local -a argv=()
  { mapfile -d '' -t argv < "/proc/$1/cmdline"; } 2>/dev/null || return 1
  (( ${#argv[@]} >= 2 )) || return 1
  [[ "${argv[0]##*/}" == node || "${argv[0]##*/}" == nodejs ]] || return 1
  [[ "${argv[1]}" == */setup-server.mjs || "${argv[1]}" == setup-server.mjs ]]
}
kill_and_wait() {   # kill_and_wait <pid>: TERM, KILL after 5 s; true once it's gone
  local start i
  start="$(proc_start "$1")" || return 0
  kill -TERM "$1" 2>/dev/null || true
  for i in $(seq 1 50); do [[ "$(proc_start "$1" || true)" == "$start" ]] || return 0; sleep 0.1; done
  kill -KILL "$1" 2>/dev/null || true
  for i in $(seq 1 20); do [[ "$(proc_start "$1" || true)" == "$start" ]] || return 0; sleep 0.1; done
  return 1
}
port_listener() { ss -ltnpH "sport = :$1" 2>/dev/null || true; }   # ss's lines for what listens on <port>
# A setup page an earlier run left (its installer gone: a closed session, a kill -9) holds $SETUP_PORT, and the new
# one couldn't start. Ours is stopped: the one the pid file names, or the one on the port when it is node running
# setup-server.mjs (an installer from before the pid file). Anything else listening there is left alone: this
# fails, and STALE_HOLDER says what it is. So does a page whose installer still runs: that's another install.
STALE_HOLDER=""
stop_stale_wizard() {
  local pid ipid out
  STALE_HOLDER=""
  if setup_dir_trusted; then
    if ipid="$(pidfile_pid "$INSTALLER_PID_FILE")" && [[ "$ipid" != "$$" ]]; then
      STALE_HOLDER="the setup page of an install that is still running (pid $ipid)"
      return 1
    fi
    if pid="$(pidfile_pid "$WIZ_PID_FILE")" && is_setup_server "$pid" && kill_and_wait "$pid"; then
      ok "stopped the setup page an earlier run left (pid $pid)"
    fi
    rm -f "$WIZ_PID_FILE"
  fi
  out="$(port_listener "$SETUP_PORT")"
  [[ -n "$out" ]] || return 0
  if [[ "$out" =~ pid=([0-9]+) ]]; then
    pid="${BASH_REMATCH[1]}"
    if is_setup_server "$pid" && kill_and_wait "$pid"; then
      ok "stopped the setup page an earlier run left on :$SETUP_PORT (pid $pid)"; return 0
    fi
    STALE_HOLDER="pid $pid, $(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || echo '?')"
  else
    STALE_HOLDER="$(tr -s ' \n' ' ' <<< "$out")"   # no pid shown: not root's to see
  fi
  STALE_HOLDER="${STALE_HOLDER:0:300}"
  return 1
}
# Start the setup page: as a unit of its own where systemd runs this (a failed install's unit takes every process
# of its own as it ends; the page must outlive it to show the failure), else in a session of its own (a closed
# terminal doesn't take it). Its output goes to the log, never to this run's stdout: a page left running must not
# hold the caller's pipe. The setup code isn't in its environment (anyone can read a unit's Environment=): it reads
# SETUP_CODE_FILE. Its pid: whoever listens on the port once that's a setup page (setsid may fork; a unit's
# MainPID would need systemd's word).
start_wizard() {
  local node pid="" i kv out
  local -a env=(SETUP_CODE_FILE="$SETUP_CODE_FILE" SETUP_HOST_FILE="$HOST_FILE" SETUP_PROGRESS_FILE="$SETUP_PROGRESS"
    SETUP_PORT="$SETUP_PORT" SETUP_USER_FILE="$ADMIN_USER_FILE" SETUP_PASS_FILE="$ADMIN_PASS_FILE"
    SETUP_DEV_FILE="$DEV_FILE" SETUP_INSTALLER_PID_FILE="$INSTALLER_PID_FILE" SETUP_WIZARD_PID_FILE="$WIZ_PID_FILE"
    SETUP_LOG="$INSTALL_LOG" SETUP_RERUN="$RERUN_CMD" SETUP_LINGER_SEC="$SETUP_LINGER_SEC")
  node="$(command -v node)" || return 1
  if [[ "$(detach_via)" == systemd ]] && [[ "$(id -u)" == 0 || "${INSTALL_SYSTEMD_USER:-0}" == 1 ]]; then
    local -a setenv=()
    for kv in "${env[@]}"; do setenv+=("--setenv=$kv"); done
    "${SYSTEMCTL[@]}" reset-failed "$WIZ_UNIT.service" >/dev/null 2>&1 || true
    "${SYSTEMD_RUN[@]}" --unit="$WIZ_UNIT" --collect --quiet --service-type=exec \
      --description="Genie server setup page (deploy/setup-server.mjs)" \
      -p StandardOutput="append:$INSTALL_LOG" -p StandardError="append:$INSTALL_LOG" \
      "${setenv[@]}" "$node" "$SCRIPT_DIR/setup-server.mjs" || return 1
  else
    env "${env[@]}" setsid "$node" "$SCRIPT_DIR/setup-server.mjs" </dev/null >>"$INSTALL_LOG" 2>&1 &
  fi
  for i in $(seq 1 50); do
    out="$(port_listener "$SETUP_PORT")"
    if [[ "$out" =~ pid=([0-9]+) ]] && is_setup_server "${BASH_REMATCH[1]}"; then pid="${BASH_REMATCH[1]}"; break; fi
    sleep 0.1
  done
  [[ -n "$pid" ]] || return 1
  WIZ_PID="$pid"
  write_pidfile "$WIZ_PID_FILE" "$WIZ_PID"
}
stop_wizard() {     # the setup page this run started: by its pid file, or on its port (stopped before the file)
  local pid out
  if pid="$(pidfile_pid "$WIZ_PID_FILE")" && is_setup_server "$pid"; then kill_and_wait "$pid" || true; fi
  rm -f "$WIZ_PID_FILE"
  out="$(port_listener "$SETUP_PORT")"
  if [[ "$out" =~ pid=([0-9]+) ]] && is_setup_server "${BASH_REMATCH[1]}"; then kill_and_wait "${BASH_REMATCH[1]}" || true; fi
}
wait_for_host() {   # until the host is confirmed on the setup page: SETUP_WAIT_SEC at most (an hour)
  local i
  for i in $(seq 1 "$SETUP_WAIT_SEC"); do
    [[ -s "$HOST_FILE" ]] && return 0
    proc_start "$WIZ_PID" >/dev/null || die "the setup page stopped before the host was confirmed (log: $INSTALL_LOG)."
    sleep 1
  done
  [[ -s "$HOST_FILE" ]] || die "Setup UI did not capture a public host (nobody confirmed it within $SETUP_WAIT_SEC s): run the installer again to ask again."
}

# --- nginx: the proxy it believes ----------------------------------------------------------------------------
# The admin's site takes a visitor's address from X-Forwarded-For only on a connection from these (set_real_ip_from):
# whoever they are can choose the address the admin sees, which its logins log and throttle, the connector's
# MCP_ALLOWED_FROM and the outside agents' allowed addresses go by. TRUSTED_PROXIES when given, else the list the
# site has (a re-run keeps what its owner set; "none" as the site says it), else the cloud's ingress, the one peer
# public traffic arrives from (10.107.3.66: the only address in the sign-in records of the server this was written
# on, from August until nginx began to resolve visitors' addresses in December 2026). Not its /24: the SSH bastion
# (10.107.3.85) is in it, and a bastion forwards connections. The 10.0.0.0/8 the site had until 2026-12-24 isn't
# kept: any host on the cloud's private network could reach :3000 and claim any address.
# Too narrow fails the other way, loudly but not open: were the ingress to move, every visitor would look like it
# (the connector's allowlist would refuse Anthropic, the agents' keys with addresses would be refused, one login
# throttle for everyone) until TRUSTED_PROXIES names the new one. On another cloud the default names no peer of its
# own: nginx keeps each connection's address, right when nothing is in front, and when a proxy is, every visitor
# looks like it until TRUSTED_PROXIES names it.
TRUSTED_PROXIES_DEFAULT="10.107.3.66"
site_trusted_proxies() {  # the list in the admin's site ("none" when it says so); fails without one, or with 10/8
  local site="$NGINX_DIR/sites-available/ft-admin" list
  [[ -f "$site" ]] || return 1
  if grep -q '^[[:space:]]*# TRUSTED_PROXIES=none' "$site"; then echo none; return 0; fi
  list="$(sed -nE 's/^[[:space:]]*set_real_ip_from[[:space:]]+([^;[:space:]]+)[[:space:]]*;.*/\1/p' "$site" | tr '\n' ' ')"
  list="${list% }"
  [[ -n "$list" && "$list" != "10.0.0.0/8" ]] || return 1
  printf '%s\n' "$list"
}
valid_proxy() {           # an IPv4 or IPv6 address, or a range of them (a/len)
  local ip="${1%%/*}" len="" o
  if [[ "$1" == */* ]]; then len="${1#*/}"; [[ "$len" =~ ^[0-9]{1,3}$ ]] || return 1; fi
  if [[ "$ip" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]]; then
    for o in "${BASH_REMATCH[@]:1}"; do (( 10#$o <= 255 )) || return 1; done
    [[ -z "$len" ]] || (( 10#$len <= 32 ))
  else
    [[ "$ip" == *:* && "$ip" =~ ^[0-9A-Fa-f:.]+$ ]] || return 1
    [[ -z "$len" ]] || (( 10#$len <= 128 ))
  fi
}
trusted_proxies() {       # the list to write, spaces between, or "none"; fails naming the entry that isn't an address
  local given="${TRUSTED_PROXIES:-}" e
  local -a list
  if [[ -z "${given//[[:space:],]/}" ]]; then given="$(site_trusted_proxies)" || given="$TRUSTED_PROXIES_DEFAULT"; fi
  read -ra list <<< "${given//,/ }"
  if [[ "${list[*]}" == none ]]; then echo none; return 0; fi
  for e in "${list[@]}"; do valid_proxy "$e" || { printf '%s\n' "$e"; return 1; }; done
  printf '%s\n' "${list[*]}"
}
real_ip_lines() {         # real_ip_lines <trusted_proxies' list>: the site's lines for it
  local e
  if [[ "$1" == none ]]; then echo "    # TRUSTED_PROXIES=none: nothing in front, nginx keeps each connection's own address."; return 0; fi
  for e in $1; do printf '    set_real_ip_from  %s;\n' "$e"; done
  printf '    real_ip_header    X-Forwarded-For;\n    real_ip_recursive on;\n'
}

# --- nginx: the setup page's site, the admin's --------------------------------------------------------------
# The setup page's site at the domain root while it runs. When the page isn't there (gone after a failed install,
# or not up yet) the root answers 503 saying what to do, not a bare 502.
setup_vhost_enable() {
  local logpath="$INSTALL_LOG"
  [[ "$logpath" =~ ^[A-Za-z0-9/._-]+$ ]] || logpath="the installer's log"
  cat > "$NGINX_DIR/sites-available/genie-setup" <<EOF
# TEMPORARY — active only during install; replaced by ft-admin at the end.
server {
    listen $SETUP_PORT_PUBLIC;
    listen [::]:$SETUP_PORT_PUBLIC;
    server_name _;
    location / {
        proxy_pass http://127.0.0.1:$SETUP_PORT;
        proxy_http_version 1.1;
        proxy_set_header Host              \$host;
        proxy_set_header X-Forwarded-Host  \$host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 300s;
        proxy_buffering off;            # stream progress updates immediately
    }
    # The setup page isn't running: the installer stopped (or the page is starting).
    error_page 502 504 = @setup_gone;
    location @setup_gone {
        default_type text/plain;
        add_header Cache-Control no-store always;
        return 503 "Genie server setup: the setup page is not running right now. If the installer stopped, its log on the server is $logpath. Run the installer again to continue (deploy/install.sh as root, or re-apply the Genie Local recipe): it picks up a host and login already confirmed here.";
    }
}
EOF
  ln -sf "$NGINX_DIR/sites-available/genie-setup" "$NGINX_DIR/sites-enabled/genie-setup"
  rm -f "$NGINX_DIR/sites-enabled/default" "$NGINX_DIR/sites-enabled/ft-admin"
}
# The admin's site on, the setup page's off: at the handoff of a run with the setup page, and in section 12 of a run
# without one, whose box may hold the genie-setup site of an earlier run (2026-12-18: nginx then warned of a
# conflicting server name "_" and both stayed on).
admin_vhost_enable() {
  ln -sf "$NGINX_DIR/sites-available/ft-admin" "$NGINX_DIR/sites-enabled/ft-admin"
  rm -f "$NGINX_DIR/sites-enabled/default" "$NGINX_DIR/sites-enabled/genie-setup"
}
retire_setup_files() { rm -f "$NGINX_DIR/sites-available/genie-setup" "$SETUP_CODE_FILE"; }   # the code is dead now

# --- Self-check: the admin answers what a browser needs, not only its pages -----------------------------------
# On 2026-12-18 a fresh box's admin.service ran a bare `next start`: it serves the pages and leaves every WebSocket
# handshake unanswered (Next has no route for them), so the terminals hung on "Still connecting…", the boards and the
# browser bridge were dead, and the install said it went well. The sockets are admin/server.mjs's (its "upgrade"
# handler): a terminal's handshake without a session is refused at once, 401, when its Origin is the box's host, and
# 403 when it's another site (the Origin is checked first). Neither needs a session or a secret. SELFCHECK_ADMIN_URL
# (the admin's port) and SELFCHECK_SITE_URL (nginx's) are for the tests.
SELFCHECK_ADMIN_URL="${SELFCHECK_ADMIN_URL:-http://127.0.0.1:3002}"
SELFCHECK_SITE_URL="${SELFCHECK_SITE_URL:-http://127.0.0.1:3000}"
SELFCHECK_FAIL=""   # what a check found wrong, in a sentence
pty_probe() {       # pty_probe <base URL> <origin> [host]: the status a terminal's handshake gets; 000: none in 5 s
  local args=(-s -o /dev/null -w '%{http_code}' --max-time 5 -H 'Connection: Upgrade' -H 'Upgrade: websocket'
    -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H "Origin: $2")
  [[ -z "${3:-}" ]] || args+=(-H "Host: $3")
  curl "${args[@]}" "$1/admin/pty" 2>/dev/null || true
}
probe_words() {     # a probe's status for a sentence
  case "$1" in 000|"") echo "nothing within 5 s" ;; *) echo "$1" ;; esac
}
# The unit and the admin's own answers (on its port, before nginx).
selfcheck_admin() {
  local exec code i
  exec="$(systemctl show -p ExecStart --value admin.service 2>/dev/null)"
  exec="$(sed -n 's/.*argv\[\]=\([^;]*[^; ]\) *;.*/\1/p' <<< "$exec" | head -n 1)"
  if [[ "$exec" != *"admin-ctl serve"* && "$exec" != *server.mjs* ]]; then
    SELFCHECK_FAIL="admin.service doesn't start admin/server.mjs (it runs: ${exec:-nothing}), so the terminals, boards and browser bridge can't connect."
    return 1
  fi
  ok "admin.service starts admin/server.mjs ($exec)"
  for i in 1 2; do
    code="$(pty_probe "$SELFCHECK_ADMIN_URL" "https://$PUBLIC_HOST")"
    [[ "$code" == 401 ]] && break
  done
  case "$code" in
    401) ;;
    403) SELFCHECK_FAIL="The admin refuses its own host as the terminals' origin: admin.service's APP_PUBLIC_HOSTS isn't $PUBLIC_HOST."
         return 1 ;;
    *)   SELFCHECK_FAIL="The terminals' socket (/admin/pty on the admin's port) answered $(probe_words "$code") instead of 401 to a handshake without a session: the terminals would hang on \"Still connecting\"."
         return 1 ;;
  esac
  code="$(pty_probe "$SELFCHECK_ADMIN_URL" "https://selfcheck.invalid")"
  if [[ "$code" != 403 ]]; then
    SELFCHECK_FAIL="The terminals' socket answered $(probe_words "$code") instead of 403 to a handshake from another site's origin."
    return 1
  fi
  ok "the terminals' socket answers: 401 without a session, 403 from another site"
}
# nginx: the admin's site alone on its port, and the terminals' socket through it with the box's host. On a run with
# the setup page, after the hand-over (until then the setup page's site holds :3000).
selfcheck_site() {
  local f out code end extra=()
  for f in default genie-setup; do
    if [[ -e "$NGINX_DIR/sites-enabled/$f" || -L "$NGINX_DIR/sites-enabled/$f" ]]; then SELFCHECK_FAIL="nginx still has its $f site on beside the admin's."; return 1; fi
  done
  if [[ ! -e "$NGINX_DIR/sites-enabled/ft-admin" ]]; then SELFCHECK_FAIL="nginx doesn't have the admin's site (ft-admin) on."; return 1; fi
  for f in "$NGINX_DIR"/sites-enabled/*; do [[ "${f##*/}" == ft-admin ]] || extra+=("${f##*/}"); done
  (( ${#extra[@]} == 0 )) || warn "nginx has other sites on beside the admin's, kept: ${extra[*]}"
  if ! out="$(nginx -t 2>&1)"; then SELFCHECK_FAIL="nginx's configuration doesn't pass nginx -t."; return 1; fi
  if grep -q 'conflicting server name.*:3000' <<< "$out"; then
    SELFCHECK_FAIL="nginx reports a $(grep -m 1 -o 'conflicting server name "[^"]*"' <<< "$out") on :3000: another site answers for the admin's."
    return 1
  fi
  end=$((SECONDS + 15))   # a reload takes effect in the workers a moment after it returns
  while :; do
    code="$(pty_probe "$SELFCHECK_SITE_URL" "https://$PUBLIC_HOST" "$PUBLIC_HOST")"
    [[ "$code" != 401 && $SECONDS -lt $end ]] || break
    sleep 1
  done
  if [[ "$code" != 401 ]]; then
    SELFCHECK_FAIL="Through nginx (:3000, host $PUBLIC_HOST) the terminals' socket answered $(probe_words "$code") instead of 401, while the admin itself answers: nginx's site is at fault."
    return 1
  fi
  ok "nginx: the admin's site alone, and the terminals' socket through it (401 without a session)"
}
selfcheck_fail() {  # a check's sentence as the install's end, in the log and on the setup page
  FAIL_REASON="$SELFCHECK_FAIL"
  printf '\033[1;31mERROR:\033[0m %s\n' "$SELFCHECK_FAIL" >&2
  exit 1
}
# Section 13's end without the setup page: the whole self-check, after nginx's reload.
self_check() {
  log "Self-check: admin.service, the terminals' socket, nginx"
  selfcheck_admin || selfcheck_fail
  selfcheck_site || selfcheck_fail
}
# Section 13's end with the setup page, the admin serving on :3002: the self-check's first half while the page can
# still show it, the admin's site in place of the page's, then nginx's half (a failure there is in the log and the
# exit code only: the page is gone, and the run's setup folder with it, so a re-run doesn't bring it back).
hand_over() {
  log "Self-check: admin.service and the terminals' socket"
  begin_stage selfcheck
  selfcheck_admin || selfcheck_fail
  admin_vhost_enable                        # in effect at the reload below
  if ! nginx -t >/dev/null 2>&1; then
    nginx -t || true
    setup_vhost_enable                      # the page's site stays, to show it
    SELFCHECK_FAIL="nginx's configuration with the admin's site doesn't pass nginx -t (the log has its words); the setup page stays."
    selfcheck_fail
  fi
  end_stage selfcheck
  stage ready done
  sleep 2   # let the setup page render the final "ready" state before the swap
  systemctl reload nginx || systemctl restart nginx || true
  ok "nginx now serves /admin — setup UI retired"
  HANDED_OVER=1
  stop_wizard
  retire_setup_files
  log "Self-check: nginx and the terminals' socket through it"
  selfcheck_site || selfcheck_fail
}

# --- admin/.env.local (section 8) ---------------------------------------------------------------------------
write_env_local() {
  ENV_FILE="$INSTALL_DIR/admin/.env.local"
  if [[ -f "$ENV_FILE" ]]; then
    warn ".env.local exists; leaving it untouched."
  else
    [[ -n "$ADMIN_PASSWORD" ]] || { ADMIN_PASSWORD="$(gen_pw)"; warn "Generated ADMIN_PASSWORD."; }
    APP_ENC_KEY="$(gen_secret)"
    ( umask 077
      cat > "$ENV_FILE" <<EOF
# Generated by deploy/install.sh
DATABASE_URL=postgresql://$DB_USER:$DB_PASSWORD@localhost:5432/$DB_NAME
PROJECTS_ROOT=$INSTALL_DIR/projects
APP_ENC_KEY=$APP_ENC_KEY
ADMIN_USER=$ADMIN_USER
ADMIN_PASSWORD=$ADMIN_PASSWORD
EOF
    )
    chown "$GENIE_USER":"$GENIE_USER" "$ENV_FILE"
    chmod 600 "$ENV_FILE"
    ok ".env.local written (ADMIN_USER=$ADMIN_USER)"
  fi
  forget_admin_pass
}
# The password chosen on the setup page stays in $ADMIN_PASS_FILE (0600, root's) until .env.local holds the admin's
# login: a run that dies before (2026-12-18: just after the host was confirmed) leaves it for the next run.
forget_admin_pass() {
  local chosen
  [[ -f "$ENV_FILE" && -e "$ADMIN_PASS_FILE" ]] || return 0
  chosen="$(tr -d '\n' < "$ADMIN_PASS_FILE")"
  if [[ -n "$chosen" ]] && ! grep -qxF "ADMIN_PASSWORD=$chosen" "$ENV_FILE"; then
    warn "the admin password chosen on the setup page isn't the one in $ENV_FILE (that file was there before): sign in with the one in it."
  fi
  rm -f "$ADMIN_PASS_FILE"
}

# --- How a run ends -----------------------------------------------------------------------------------------
INTERRUPTED_BY=""
LOG_FWD_PID=""
# The install failed: where, on the setup page (the stage it was in, and how it ended), and in the log.
setup_fail() {      # setup_fail <exit code>
  local detail="${FAIL_REASON:-exit $1${INTERRUPTED_BY:+ ($INTERRUPTED_BY)}${LAST_STEP:+ during: $LAST_STEP}}"
  detail="${detail//[$'\n|']/ }"
  if [[ "$SETUP_UI" == "1" ]]; then
    stage "$(failed_stage)" failed
    stage installer "failed|$detail"
  fi
  warn "install failed ($detail)."
  if [[ "$SETUP_UI" == "1" && -s "$HOST_FILE" && "$HANDED_OVER" != 1 ]]; then
    warn "  The setup page shows where; it stays up for ${SETUP_LINGER_SEC} s, or until the installer runs again."
  fi
  warn "  Log: $INSTALL_LOG. Run it again: $RERUN_CMD (a host and login already confirmed are picked up)."
}
# Every end of a run: a signal (on_signal: exit 128+n), an error under set -e, die, exit. Once (it drops itself).
on_exit() {
  local rc=$?
  trap - EXIT HUP INT TERM
  trap '' PIPE        # its last words to a closed output mustn't cut it short
  set +e
  if (( rc != 0 )); then
    setup_fail "$rc"
    # Before the host is confirmed nobody watches the page: it goes. After, it stays to show the failure and goes
    # by itself SETUP_LINGER_SEC after this run ends (setup-server.mjs); a re-run stops it at once.
    if [[ "$HANDED_OVER" == 1 ]]; then
      # nginx serves the admin already: no page to show it on, and a re-run mustn't bring one back over the admin.
      stop_wizard
      if setup_dir_trusted; then rm -rf "$SETUP_DIR"; fi
    elif [[ "$SETUP_UI" == 1 && ! -s "$HOST_FILE" ]]; then stop_wizard; fi
  else
    stage installer done
    stop_wizard
    if setup_dir_trusted; then rm -rf "$SETUP_DIR"; fi   # what the page collected is in the units and .env.local
  fi
  ( umask 077; mkdir -p "$INSTALL_STATE_DIR" && printf '%s %s\n' "$$" "$rc" > "$INSTALL_STATE_DIR/exit" )
  if [[ -n "$LOG_FWD_PID" ]]; then   # let the log's last lines reach the file (and the caller) first
    exec >&- 2>&-
    for _ in $(seq 1 30); do kill -0 "$LOG_FWD_PID" 2>/dev/null || break; sleep 0.1; done
  fi
  exit "$rc"
}
on_signal() { INTERRUPTED_BY="SIG$1"; exit "$2"; }
install_traps() {
  trap on_exit EXIT
  trap 'on_signal HUP 129' HUP
  trap 'on_signal INT 130' INT
  trap 'on_signal TERM 143' TERM
  trap 'on_signal PIPE 141' PIPE
}
# A run in the foreground writes the log too, and reaches the caller only while the caller listens: tee -p goes on
# writing the log when the pipe to the caller is gone (it ignores SIGPIPE), and ignores the hang-up and Ctrl-C, so
# it records how the run ended. The installer itself then never writes into a dead pipe: a closed terminal can
# still stop it (SIGHUP, reported by the trap), a dead pipe or tee downstream can't.
log_to_file_too() {
  ( umask 077; : >> "$INSTALL_LOG" )
  exec > >(trap '' HUP INT TERM; exec tee -p -a "$INSTALL_LOG") 2>&1
  LOG_FWD_PID=$!
}
# This process is the install now: one at a time, and where its log starts (for a second caller to follow it).
claim_run() {
  local pid
  ( umask 077; mkdir -p "$INSTALL_STATE_DIR" ); chmod 0700 "$INSTALL_STATE_DIR"
  if pid="$(pidfile_pid "$INSTALL_STATE_DIR/installer.pid")" && [[ "$pid" != "$$" ]]; then
    die "another install is running (pid $pid); its log: $INSTALL_LOG. Run this from a login session to follow it from its start."
  fi
  write_pidfile "$INSTALL_STATE_DIR/installer.pid" "$$"
  if [[ -z "$DETACHED_RUN" ]]; then
    ( umask 077; : >> "$INSTALL_LOG" )
    stat -c %s "$INSTALL_LOG" > "$INSTALL_STATE_DIR/log-offset"
  fi
}

# Section 2b's work (deploy/tests run it): the public host, from the caller, an earlier run's setup page, the
# installed box, or a person on the setup page; the admin login chosen there with it.
public_host_step() {
  if ! stop_stale_wizard; then
    if [[ -z "$PUBLIC_HOST" ]]; then
      die "port $SETUP_PORT, the setup page's, is taken by something that isn't one: $STALE_HOLDER. Stop it (or run with SETUP_PORT=<a free port>), then run the installer again."
    fi
    warn "port $SETUP_PORT is taken by $STALE_HOLDER: left alone (this run has no setup page)."
  fi
  if [[ -z "$PUBLIC_HOST" ]] && ! confirmed_host >/dev/null; then
    if PUBLIC_HOST="$(existing_public_host)"; then
      ok "this box is installed for $PUBLIC_HOST (admin.service): kept, no setup page (PUBLIC_HOST=<host> to change it)"
    fi
  fi
  if [[ -z "$PUBLIC_HOST" ]]; then
    SETUP_UI=1
    log "Bringing up the setup UI (nginx :$SETUP_PORT_PUBLIC → setup server :$SETUP_PORT)"
    prepare_setup_dir
    # One-time code gating the public setup form (see setup-server.mjs). Also
    # written to a root-only file so the operator can find it without scrolling
    # the installer's console; removed once the setup UI is retired.
    load_setup_token

    # Temporary nginx: the whole domain root proxies to the setup server. Swapped
    # for the real admin vhost at the end (see the handoff after services start).
    setup_vhost_enable
    nginx -t >/dev/null 2>&1 && { systemctl restart nginx || systemctl start nginx; } \
      || die "temporary setup nginx config failed to validate."

    # Start the setup server (stays up for the whole install; retired at the end). It tells the installer is gone
    # by this pid file.
    write_pidfile "$INSTALLER_PID_FILE" "$$"
    start_wizard || die "setup server failed to start on :$SETUP_PORT (log: $INSTALL_LOG)."
    if [[ "$RESUMED" == 1 ]]; then
      PUBLIC_HOST="$(confirmed_host)"
      ok "resuming: the host was confirmed on the setup page by an earlier run; not asking again."
    else
      begin_stage host
      echo
      warn "ACTION REQUIRED: open this box's public URL in a browser and confirm the host."
      warn "  e.g. https://<your-domain>/?token=$SETUP_TOKEN  — then leave the page open to watch progress."
      warn "  Setup code (required by the form): $SETUP_TOKEN"
      warn "  (also saved in $SETUP_CODE_FILE)"
      echo
      # Wait (up to 1h) for the operator to confirm; the setup server writes the host.
      wait_for_host
      PUBLIC_HOST="$(confirmed_host)" || die "the setup page wrote a host this installer can't use: $(head -c 300 "$HOST_FILE" | tr -dc '[:print:]')"
    fi
    # Adopt the admin login chosen in the setup UI. The password stays in $ADMIN_PASS_FILE (0600) until section 8
    # has written it into admin/.env.local: a run that dies before leaves it for the next.
    adopt_setup_values ui
    end_stage host
    ok "public host confirmed: $PUBLIC_HOST (admin user: $ADMIN_USER)"
  else
    adopt_setup_values fill
    ok "public host provided: $PUBLIC_HOST (setup UI skipped)"
  fi
}

# deploy/tests and deploy/nginx-real-ip.sh source this file for its functions: nothing below runs then (nor above:
# only settings and functions).
if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then return 0; fi

# ---------------------------------------------------------------------------
# 0. Preflight
# ---------------------------------------------------------------------------
need_root
claim_run
[[ -n "$DETACHED_RUN" ]] || log_to_file_too
install_traps
log "Install started $(date -Is) (pid $$${DETACHED_RUN:+, detached})"
log "Preflight checks"
if [[ -r /etc/os-release ]]; then
  . /etc/os-release
  [[ "${ID:-}" == "ubuntu" ]] || warn "Not Ubuntu (ID=$ID); proceeding anyway."
  [[ "${VERSION_ID:-}" == "24.04" ]] || warn "Expected Ubuntu 24.04, found ${VERSION_ID:-unknown}; proceeding."
fi
export DEBIAN_FRONTEND=noninteractive
ok "root, os=${ID:-?} ${VERSION_ID:-?}"
# Who nginx will believe X-Forwarded-For from (section 12): checked now, before anything is installed.
TRUSTED_PROXIES_LIST="$(trusted_proxies)" \
  || die "The proxies nginx is to believe (TRUSTED_PROXIES, else the admin's site's set_real_ip_from): '$TRUSTED_PROXIES_LIST' is not an address or a range (e.g. 10.107.3.66 or 10.107.3.0/24, or none)."

# ---------------------------------------------------------------------------
# 1. Base packages
# ---------------------------------------------------------------------------
log "Installing base packages (apt)"
apt-get update -qq
apt-get install -y -qq \
  ca-certificates curl gnupg git tmux openssl sudo lsb-release \
  nginx build-essential >/dev/null
ok "nginx present, tmux $(tmux -V | awk '{print $2}')"

# PostgreSQL from the PGDG repo (Ubuntu 24.04's default repo ships 16; the
# default $PG_MAJOR). Falls back to the distro package if PGDG fails.
log "Installing PostgreSQL $PG_MAJOR (PGDG repo)"
if command -v psql >/dev/null && psql --version | grep -q " $PG_MAJOR\."; then
  ok "PostgreSQL $(psql --version | awk '{print $3}') already present"
else
  install -d /usr/share/postgresql-common/pgdg
  curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
    -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc 2>/dev/null || true
  echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" \
    > /etc/apt/sources.list.d/pgdg.list
  if apt-get update -qq 2>/dev/null && \
     apt-get install -y -qq "postgresql-$PG_MAJOR" "postgresql-contrib-$PG_MAJOR" >/dev/null 2>&1; then
    ok "PostgreSQL $(psql --version | awk '{print $3}') (PGDG)"
  else
    warn "PGDG install failed; falling back to distro postgresql."
    rm -f /etc/apt/sources.list.d/pgdg.list
    apt-get update -qq
    apt-get install -y -qq postgresql postgresql-contrib >/dev/null
    ok "PostgreSQL $(psql --version | awk '{print $3}') (distro)"
  fi
fi

# ---------------------------------------------------------------------------
# 2. Node.js 24 (NodeSource), at least $NODE_MIN
# ---------------------------------------------------------------------------
log "Installing Node.js ${NODE_MAJOR}.x (>= ${NODE_MIN})"
node_ok() {
  local v; v="$(node -v 2>/dev/null)"; v="${v#v}"
  [[ "$v" == ${NODE_MAJOR}.* ]] && command -v npm >/dev/null \
    && [[ "$(printf '%s\n%s\n' "$NODE_MIN" "$v" | sort -V | head -n1)" == "$NODE_MIN" ]]
}
if node_ok; then
  ok "Node $(node -v) already present"
else
  command -v node >/dev/null && warn "Node $(node -v) is below the patched ${NODE_MIN} (or another line); upgrading."
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - >/dev/null 2>&1
  apt-get install -y -qq nodejs >/dev/null
  ok "Node $(node -v), npm $(npm -v)"
  node_ok || warn "Node $(node -v) is still below ${NODE_MIN}: NodeSource may lag the security release; re-run later."
fi

# ---------------------------------------------------------------------------
# 2b. Setup UI — bring nginx up now, serve the setup page at the domain root
# ---------------------------------------------------------------------------
# Nothing about the public domain is hardcoded. We stand nginx up immediately on
# the public port, proxying the domain ROOT to a small setup server on :3001.
# Opening the box's public URL shows the setup page: it auto-detects the host,
# and once confirmed the SAME page streams live install progress until admin is
# ready — at which point nginx flips the root to /admin and the setup server is
# retired. Skipped entirely when PUBLIC_HOST is supplied (unattended installs).
#
# A re-run: a setup page an earlier run left is stopped first (never anything else on the port); a host that run
# had confirmed is picked up, with the login chosen with it, and nobody is asked again; on a box already installed,
# the host it was installed for is kept (no setup page).
public_host_step

# ---------------------------------------------------------------------------
# 3. genie user
# ---------------------------------------------------------------------------
log "Ensuring user '$GENIE_USER'"
if id "$GENIE_USER" >/dev/null 2>&1; then
  ok "user '$GENIE_USER' exists"
else
  adduser --disabled-password --gecos "" "$GENIE_USER"
  usermod -aG sudo "$GENIE_USER"
  ok "created user '$GENIE_USER' (sudo group)"
fi
# A systemd user manager for genie from boot, with no login: the admin runs each project's script in a scope of its
# own under it (src/lib/runner.ts), for the memory / CPU caps and a Stop that takes everything the script started.
loginctl enable-linger "$GENIE_USER"
ok "'$GENIE_USER' lingers (its own systemd user manager)"

# ---------------------------------------------------------------------------
# 4. Global npm tooling
# ---------------------------------------------------------------------------
log "Installing global npm packages"
# Claude Code CLI + agent-browser (headless Chrome live view / researcher agent).
# npm 12 skips install scripts, so claude-code's postinstall (its native binary) needs --allow-scripts.
npm install -g --silent --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code agent-browser >/dev/null 2>&1 || \
  warn "Global npm install of claude-code/agent-browser failed (network?); continuing."
# If claude still won't run (postinstall skipped), run the package's script once by hand; never fatal.
CLAUDE_BIN="$(npm prefix -g 2>/dev/null)/bin/claude"
if [[ -x "$CLAUDE_BIN" ]] && ! "$CLAUDE_BIN" --version >/dev/null 2>&1; then
  node "$(npm root -g)/@anthropic-ai/claude-code/install.cjs" >/dev/null 2>&1 || true
  if "$CLAUDE_BIN" --version >/dev/null 2>&1; then
    ok "claude-code postinstall run by hand; claude works"
  else
    warn "claude --version still fails after the postinstall fallback"
  fi
fi

# @genie/vps-stats is private — install the vendored copy globally.
STATS_GLOBAL="$(npm root -g)/@genie/vps-stats"
log "Installing vendored @genie/vps-stats"
if [[ -d "$SCRIPT_DIR/vendor/vps-stats" ]]; then
  mkdir -p "$(dirname "$STATS_GLOBAL")"
  rm -rf "$STATS_GLOBAL"
  cp -r "$SCRIPT_DIR/vendor/vps-stats" "$STATS_GLOBAL"
  ok "@genie/vps-stats -> $STATS_GLOBAL"
else
  warn "vendor/vps-stats not found; genie-stats will be skipped."
fi

# ---------------------------------------------------------------------------
# 5. Get the code
# ---------------------------------------------------------------------------
log "Placing the code at $INSTALL_DIR"
mkdir -p "$INSTALL_DIR"
if [[ -e "$INSTALL_DIR/admin/package.json" ]]; then
  ok "tree already present at $INSTALL_DIR"
elif [[ -n "$SOURCE_DIR" ]]; then
  # Copy a local tree (used for testing the current working copy).
  cp -a "$SOURCE_DIR/." "$INSTALL_DIR/"
  ok "copied local tree from $SOURCE_DIR"
else
  # git clone requires an empty target; clone to temp then move contents.
  tmp="$(mktemp -d)"
  git clone --depth 1 "$REPO_URL" "$tmp/repo"
  cp -a "$tmp/repo/." "$INSTALL_DIR/"
  rm -rf "$tmp"
  ok "cloned $REPO_URL"
fi
mkdir -p "$INSTALL_DIR/projects"
chown -R "$GENIE_USER":"$GENIE_USER" "$INSTALL_DIR"

# ---------------------------------------------------------------------------
# 6. npm install for each package
# ---------------------------------------------------------------------------
log "Installing project dependencies (npm install)"
begin_stage deps
for pkg in admin tools tools/local-genie-mcp tools/sp; do
  if [[ -f "$INSTALL_DIR/$pkg/package.json" ]]; then
    log "  npm install: $pkg"
    as_genie "$INSTALL_DIR/$pkg" "npm install --no-audit --no-fund" >/dev/null
    ok "  deps installed: $pkg"
  fi
done
end_stage deps

# Playwright Chromium (headless UI verification). Use the tools-local, pinned
# playwright-core CLI so the browser matches tools/package.json (not whatever
# `npx playwright` floats to). System libs need root; the browser binary goes
# into the genie user's ~/.cache/ms-playwright.
log "Installing Playwright Chromium"
PW_CLI="$INSTALL_DIR/tools/node_modules/playwright-core/cli.js"
if [[ -f "$PW_CLI" ]]; then
  node "$PW_CLI" install-deps chromium >/dev/null 2>&1 \
    || warn "playwright install-deps failed; Chromium may miss shared libs."
  as_genie "$INSTALL_DIR/tools" "node '$PW_CLI' install chromium" >/dev/null 2>&1 \
    && ok "Chromium installed (~/.cache/ms-playwright)" \
    || warn "Playwright Chromium download failed (network?); UI verification may not work — rerun: cd tools && node $PW_CLI install chromium"
else
  warn "playwright-core not found under tools/; skipping Chromium."
fi

# ---------------------------------------------------------------------------
# 7. PostgreSQL: role + database
# ---------------------------------------------------------------------------
log "Configuring PostgreSQL"
begin_stage db
systemctl enable --now postgresql >/dev/null 2>&1 || service postgresql start || true

[[ -n "$DB_PASSWORD" ]] || { DB_PASSWORD="$(gen_pw)"; warn "Generated DB password."; }

role_exists="$(sudo -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='$DB_USER';" 2>/dev/null || true)"
if [[ "$role_exists" == "1" ]]; then
  set_db_role alter
  ok "role '$DB_USER' password set"
else
  set_db_role create
  ok "role '$DB_USER' created"
fi

db_exists="$(sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='$DB_NAME';" 2>/dev/null || true)"
if [[ "$db_exists" == "1" ]]; then
  ok "database '$DB_NAME' exists"
else
  sudo -u postgres psql -c "CREATE DATABASE $DB_NAME OWNER $DB_USER;" >/dev/null
  ok "database '$DB_NAME' created"
fi
end_stage db

# ---------------------------------------------------------------------------
# 8. admin/.env.local
# ---------------------------------------------------------------------------
log "Writing admin/.env.local"
# Then the password chosen on the setup page, kept until now, goes (write_env_local, forget_admin_pass).
write_env_local

# ---------------------------------------------------------------------------
# 9. .mcp.json
# ---------------------------------------------------------------------------
log "Writing .mcp.json"
MCP_FILE="$INSTALL_DIR/.mcp.json"
if [[ -f "$MCP_FILE" ]]; then
  # A box the genie manager provisioned has the file already, with its genie-* servers: keep it, and add local-genie
  # when it's missing (the admin does the same at each start, admin/src/lib/claude-memory.ts).
  if INSTALL_DIR="$INSTALL_DIR" node -e '
      const fs = require("node:fs"); const file = process.argv[1];
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      if (doc.mcpServers && doc.mcpServers["local-genie"]) process.exit(3);
      doc.mcpServers = { ...(doc.mcpServers ?? {}), "local-genie": { command: "node", args: [`${process.env.INSTALL_DIR}/tools/local-genie-mcp/server.mjs`] } };
      fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    ' "$MCP_FILE"; then
    ok ".mcp.json exists; added local-genie to it."
  elif [[ $? -eq 3 ]]; then
    ok ".mcp.json exists with local-genie; left as it is."
  else
    warn ".mcp.json exists but couldn't be read as JSON; left untouched (local-genie may be missing from it)."
  fi
else
  # The genie-* servers are optional: only configured when a Genie manager URL
  # is given, so a standalone install depends on no hosted service.
  INSTALL_DIR="$INSTALL_DIR" GENIE_API_URL="$GENIE_API_URL" GENIE_VPS_TOKEN="$GENIE_VPS_TOKEN" \
    node -e '
      const { INSTALL_DIR, GENIE_API_URL, GENIE_VPS_TOKEN } = process.env;
      const servers = {
        "local-genie": { command: "node", args: [`${INSTALL_DIR}/tools/local-genie-mcp/server.mjs`] },
      };
      if (GENIE_API_URL) {
        for (const svc of ["tracker", "security", "notify", "storage", "mail"]) {
          servers[`genie-${svc}`] = {
            type: "http",
            url: `${GENIE_API_URL}/api/vps/mcp/${svc}`,
            headers: { Authorization: `Bearer ${GENIE_VPS_TOKEN}` },
          };
        }
      }
      process.stdout.write(JSON.stringify({ mcpServers: servers }, null, 2) + "\n");
    ' > "$MCP_FILE"
  [[ -n "$GENIE_API_URL" ]] || warn "GENIE_API_URL unset: .mcp.json has only local-genie (no genie-* servers)."
  chown "$GENIE_USER":"$GENIE_USER" "$MCP_FILE"
  chmod 600 "$MCP_FILE"   # holds GENIE_VPS_TOKEN
  ok ".mcp.json written ($([[ "$GENIE_VPS_TOKEN" == REPLACE_* ]] && echo 'token is a PLACEHOLDER — edit it' || echo 'token set'))"
fi
# The CLI loads a project's .mcp.json servers only once someone said yes to them in a session's dialog; the admin
# approves these by name in ~genie/.claude/settings.json at each start (admin/src/lib/claude-memory.ts), so an agent
# started with nobody at its keyboard has local-genie from its first session.

# ---------------------------------------------------------------------------
# 10. Drizzle migrations
# ---------------------------------------------------------------------------
if [[ "$RUN_MIGRATIONS" == "1" ]]; then
  log "Running database migrations (drizzle)"
  begin_stage migrate
  # drizzle-kit does not auto-load .env.local, so pass DATABASE_URL explicitly (on stdin: migrate_db).
  # Prefer the value already in .env.local (source of truth across re-runs).
  MIGRATE_URL="$(grep -E '^DATABASE_URL=' "$ENV_FILE" | head -1 | cut -d= -f2-)"
  MIGRATE_URL="${MIGRATE_URL:-postgresql://$DB_USER:$DB_PASSWORD@localhost:5432/$DB_NAME}"
  if migrate_db "$MIGRATE_URL" >/dev/null; then
    ok "migrations applied"; end_stage migrate
  else
    warn "db:migrate failed; run it manually later."; stage migrate failed
  fi
fi

# ---------------------------------------------------------------------------
# 11. systemd units
# ---------------------------------------------------------------------------
log "Installing systemd units"
begin_stage services

cat > /etc/systemd/system/genie-stats.service <<EOF
[Unit]
Description=Genie VM stats publisher
After=network-online.target
ConditionPathExists=$STATS_GLOBAL/dist/daemon.js

[Service]
Type=simple
User=$GENIE_USER
Group=$GENIE_USER
RuntimeDirectory=genie
ExecStart=/usr/bin/node $STATS_GLOBAL/dist/daemon.js --interval 5 --output /run/genie/stats.jsonl
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

# admin-ctl — root-owned privileged helper the admin UI runs via a scoped
# NOPASSWD sudoers rule to control the prod/dev services and ship builds. The
# helper hardcodes APP_DIR=/opt/project/admin, so retarget it if INSTALL_DIR
# differs. The sudoers file references the fixed /usr/local/bin/admin-ctl path.
if [[ -f "$INSTALL_DIR/admin/ops/admin-ctl" ]]; then
  sed "s#^APP_DIR=/opt/project/admin#APP_DIR=$INSTALL_DIR/admin#" \
    "$INSTALL_DIR/admin/ops/admin-ctl" > /usr/local/bin/admin-ctl
  chown root:root /usr/local/bin/admin-ctl
  chmod 0755 /usr/local/bin/admin-ctl
  # ft-nginx-reload: `nginx -t && systemctl reload nginx`, no arguments, the one way the admin (as genie) reloads nginx
  # after it writes admin/nginx/projects.conf (an app's port, a project's route). The sudoers file names it with
  # admin-ctl; a box without it keeps the old include and the admin says "ft-nginx-reload: command not found".
  install -o root -g root -m 0755 "$INSTALL_DIR/admin/ops/ft-nginx-reload" /usr/local/bin/ft-nginx-reload
  # ft-logs-trim: the Logs page's one way to free the space the server's logs take (old archived journal files,
  # rotated logs past the 30-day floor, a listed live log emptied in place), each argument checked, a dry run first.
  # Named in the same sudoers file; a box without it shows trimming as unavailable, with this line's root command.
  if [[ -f "$INSTALL_DIR/admin/ops/ft-logs-trim" ]]; then
    install -o root -g root -m 0755 "$INSTALL_DIR/admin/ops/ft-logs-trim" /usr/local/bin/ft-logs-trim
  fi
  install -o root -g root -m 0440 \
    "$INSTALL_DIR/admin/ops/admin-supervisor.sudoers" /etc/sudoers.d/admin-supervisor
  if visudo -cf /etc/sudoers.d/admin-supervisor >/dev/null 2>&1; then
    ok "admin-ctl, ft-nginx-reload, ft-logs-trim + scoped sudoers (genie -> deploy/dev controls, nginx reload, log trims)"
  else
    rm -f /etc/sudoers.d/admin-supervisor
    warn "admin-supervisor sudoers failed validation; removed. UI deploy/dev controls disabled."
  fi
else
  warn "admin/ops/admin-ctl not found; UI deploy/dev controls will be unavailable."
fi

# admin.service — PRODUCTION instance: the built app (.next-prod) at /admin on :3002, through admin/server.mjs: Next
# and, in the same process and port, the WebSockets of the terminals (/admin/pty), the boards and the browser bridge.
# basePath/distDir come from env (see next.config.ts). nginx on :3000 fronts it. As admin/ops/admin.service, it starts
# through `admin-ctl serve` (installed just above): the release the last `admin-ctl deploy` built, or this checkout's
# server.mjs while there is none; without admin-ctl, this checkout's server.mjs. Until 2026-12-18 this unit ran a bare
# `next start`, which never answers those sockets (terminals stuck on "Still connecting…"); boxes got server.mjs only
# from the drop-in of their first `admin-ctl deploy`. The self-check (section 13) checks it.
if [[ -x /usr/local/bin/admin-ctl ]] && grep -q '^  serve)' /usr/local/bin/admin-ctl; then
  ADMIN_EXEC="/usr/local/bin/admin-ctl serve"
else
  ADMIN_EXEC="/usr/bin/node $INSTALL_DIR/admin/server.mjs"
fi
cat > /etc/systemd/system/admin.service <<EOF
[Unit]
Description=Projects Supervisor — admin (Next.js PROD, /admin on :3002)
After=network.target postgresql.service
Wants=postgresql.service

[Service]
Type=simple
User=$GENIE_USER
Group=$GENIE_USER
WorkingDirectory=$INSTALL_DIR/admin
Environment=NODE_ENV=production
Environment=PORT=3002
Environment=APP_PUBLIC_HOSTS=$PUBLIC_HOST
Environment=APP_BASE_PATH=/admin
Environment=NEXT_PUBLIC_BASE_PATH=/admin
Environment=APP_DIST_DIR=.next-prod
# server.mjs (Next + the /admin/pty, boards and browser sockets), on 127.0.0.1 and PORT.
ExecStart=$ADMIN_EXEC
# KillMode=process so restarting admin (e.g. on deploy) does NOT kill the
# project dev servers launched from the UI (they live in this unit's cgroup).
KillMode=process
# --- Box guard (deploy/box-guard.sh, deploy/README.md): the admin is the last thing to go when memory runs out ---
# Something in this cgroup taken by the kernel's OOM killer (a build, a review's claude, a tmux client) isn't the
# admin failing: it stays up instead of restarting over it (the default, stop, restarted it twice on 2026-12-06).
OOMPolicy=continue
# Back whatever happened, a clean exit included.
Restart=always
RestartSec=3
# The OOM killer takes the admin last (-1000 would exempt it outright: a box with nothing else to kill would hang).
# Its children put themselves back to 0 (src/lib/oom-shield.mjs): a terminal, an app, a build, a claude go first.
OOMScoreAdjust=-900
# Its working set stays in memory when the box is under pressure (system.slice carries the same, so it's effective).
MemoryMin=512M
MemoryLow=1G
# Ten times its siblings' share of the CPU and the disk under contention (the default weight is 100).
CPUWeight=1000
IOWeight=1000

[Install]
WantedBy=multi-user.target
EOF

# admin-dev.service — on-demand DEV instance: hot-reload Next.js at /admin-dev on
# :3003 (own .next-dev distDir so it never clobbers the prod build), through server.mjs
# like admin.service (NODE_ENV unset: Next in dev mode, its HMR socket forwarded). NO
# [Install] section: it is started/stopped from the admin UI (admin-ctl), not at boot.
cat > /etc/systemd/system/admin-dev.service <<EOF
[Unit]
Description=Projects Supervisor — admin-dev (Next.js DEV, /admin-dev on :3003)
After=network.target postgresql.service
Wants=postgresql.service

[Service]
Type=simple
User=$GENIE_USER
Group=$GENIE_USER
WorkingDirectory=$INSTALL_DIR/admin
Environment=PORT=3003
Environment=APP_PUBLIC_HOSTS=$PUBLIC_HOST
Environment=APP_BASE_PATH=/admin-dev
Environment=NEXT_PUBLIC_BASE_PATH=/admin-dev
Environment=APP_DIST_DIR=.next-dev
ExecStart=/usr/bin/node $INSTALL_DIR/admin/server.mjs
KillMode=process
# A child of the dev instance taken by the OOM killer isn't the instance failing (see admin.service).
OOMPolicy=continue
Restart=on-failure
RestartSec=3
EOF
# Daemonise the dev instance only when requested: an [Install] section makes it
# enable-able (start on boot). Without it, admin-dev stays on-demand (admin-ctl).
if [[ "$START_DEV" == "1" ]]; then
  printf '\n[Install]\nWantedBy=multi-user.target\n' >> /etc/systemd/system/admin-dev.service
fi
ok "genie-stats.service, admin.service (prod :3002: $ADMIN_EXEC), admin-dev.service (dev :3003$([[ "$START_DEV" == "1" ]] && echo ', daemonised'))"

# sp: the box from a terminal (tools/sp): the break-glass console, the Home
# widgets' twins and the agents' cockpits. On PATH, so an SSH session has it
# with the admin down.
if [[ -x "$INSTALL_DIR/tools/sp/bin/sp" ]]; then
  ln -sfn "$INSTALL_DIR/tools/sp/bin/sp" /usr/local/bin/sp
  ok "sp on PATH (tools/sp)"
fi

# Per-minute persistent stats sampler (cron). The genie-stats daemon feeds
# /run/genie/stats.jsonl (tmpfs, wiped on reboot); this copies a compact snapshot
# into a persistent file so the admin's activity graph keeps 1d/7d/30d history.
# Installed as the genie user's crontab, idempotently (drop any prior copy first).
STATS_CRON="* * * * * /usr/bin/node $INSTALL_DIR/admin/scripts/stats-history.mjs >/dev/null 2>&1"
if command -v crontab >/dev/null; then
  # `|| true`: on a box with no existing crontab, grep matches nothing and exits
  # 1, which under `set -euo pipefail` would abort the whole installer.
  ( crontab -u "$GENIE_USER" -l 2>/dev/null | grep -v -F "admin/scripts/stats-history.mjs" || true; \
    echo "$STATS_CRON" ) | crontab -u "$GENIE_USER" -
  ok "stats-history sampler cron (every minute, user $GENIE_USER)"
else
  warn "crontab not found; the stats-history graph will have no data. Install cron or schedule scripts/stats-history.mjs yourself."
fi

if [[ "$INSTALL_CODE_SERVER" == "1" ]]; then
  log "Installing code-server"
  # deploy/code-server.sh: the binary, ~genie/.config/code-server/config.yaml (localhost-only, no password of its own
  # behind the admin's login), code-server.service pinned to 127.0.0.1:$CODE_SERVER_PORT. Starting it is section 13's
  # (START=0) and the /vscode/ route section 12's (WITH_NGINX=0), with the rest of the site. On its own too, on a box
  # installed without it: `sudo deploy/code-server.sh`.
  GENIE_USER="$GENIE_USER" INSTALL_DIR="$INSTALL_DIR" CODE_SERVER_PORT="$CODE_SERVER_PORT" START=0 WITH_NGINX=0 \
    bash "$INSTALL_DIR/deploy/code-server.sh" \
    || warn "code-server setup failed; skipping its service (later: sudo deploy/code-server.sh)."
fi

# Box guard: the admin keeps running when the box runs out of memory (a cap on
# everything else, the OOM killer's order, systemd-oomd). Idempotent; on its
# own too: `sudo deploy/box-guard.sh`.
if [[ -f "$INSTALL_DIR/deploy/box-guard.sh" ]]; then
  GENIE_USER="$GENIE_USER" bash "$INSTALL_DIR/deploy/box-guard.sh" \
    || warn "box-guard.sh failed: the admin runs without its memory guard (rerun it: sudo deploy/box-guard.sh)"
fi

systemctl daemon-reload

# ---------------------------------------------------------------------------
# 12. nginx
# ---------------------------------------------------------------------------
log "Configuring nginx"

# The $connection_upgrade map (required by the site's WebSocket/HMR handling).
cat > "$NGINX_DIR/conf.d/upgrade-map.conf" <<'EOF'
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
EOF

# code-server at /vscode/ (only when its unit was installed above): the locations
# deploy/code-server.sh owns, gated by the SAME admin session cookie as /admin
# (auth_request against the admin app's /api/authcheck; a 401 bounces to the
# admin login).
VSCODE_LOCATIONS=""
if [[ -f /etc/systemd/system/code-server.service ]]; then
  VSCODE_LOCATIONS="$(CODE_SERVER_PORT="$CODE_SERVER_PORT" ADMIN_PORT=3002 bash "$INSTALL_DIR/deploy/code-server.sh" --nginx-block)"
fi

cat > "$NGINX_DIR/sites-available/ft-admin" <<EOF
# Public entrypoint (port 3000 is exposed as https://$PUBLIC_HOST).
server {
    listen 3000;
    listen [::]:3000;
    server_name $PUBLIC_HOST _;
    absolute_redirect off;   # relative redirects -> resolve to public https origin
    client_max_body_size 100m;   # allow large uploads (project source zips, the Files page's and the chat's parts)

    # Behind the cloud's ingress, the visitor's address arrives in X-Forwarded-For: taken from there only when the
    # connection is the ingress's (deploy/install.sh's TRUSTED_PROXIES; a re-run keeps this list), so the app (its
    # logins log and throttle, the connector's and the outside agents' allowed addresses) sees the visitor and not
    # the ingress, and no other host on the private network can choose the address it sees.
$(real_ip_lines "$TRUSTED_PROXIES_LIST")

    proxy_http_version 1.1;
    proxy_set_header Host              \$host;
    proxy_set_header X-Forwarded-Host  \$host;   # never a client's own (Next's Server Actions check reads it)
    proxy_set_header X-Real-IP         \$remote_addr;
    proxy_set_header X-Forwarded-For   \$proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header Upgrade           \$http_upgrade;
    proxy_set_header Connection        \$connection_upgrade;
    proxy_read_timeout 300s;
    proxy_buffering off;            # let HMR/SSE streams through (dev hot-reload)

    # Admin Next.js app — PROD (basePath /admin) on :3002.
    location /admin {
        proxy_pass http://127.0.0.1:3002;
    }

    # Hot-reload DEV instance (basePath /admin-dev) on :3003. nginx longest-prefix
    # matching sends /admin-dev* here and everything else under /admin* to :3002,
    # so the two never collide. Started on demand from the admin UI (admin-ctl).
    location /admin-dev {
        proxy_pass http://127.0.0.1:3003;
    }

    location = / { return 302 /admin; }
$VSCODE_LOCATIONS
    # Per-app live routes, GENERATED from the admin DB (apps.port).
    # Regenerated + reloaded whenever a port is edited in the admin UI.
    include $INSTALL_DIR/admin/nginx/projects.conf;
}
EOF

ok "nginx believes X-Forwarded-For from: $TRUSTED_PROXIES_LIST (TRUSTED_PROXIES)"

# The include target must exist for `nginx -t` to pass.
mkdir -p "$INSTALL_DIR/admin/nginx"
[[ -f "$INSTALL_DIR/admin/nginx/projects.conf" ]] || \
  echo "# GENERATED from the admin DB (apps.port). Empty until a project port is set." \
    > "$INSTALL_DIR/admin/nginx/projects.conf"
chown -R "$GENIE_USER":"$GENIE_USER" "$INSTALL_DIR/admin/nginx"

if [[ "$SETUP_UI" == "1" ]]; then
  # The temporary genie-setup vhost keeps serving the domain root (setup UI) on
  # :3000 for now. ft-admin is enabled at the handoff, once admin is healthy —
  # so the operator watches progress until the very end without a dead window.
  ok "nginx admin vhost prepared (activated at handoff)"
else
  # The admin's site on; the default site and a setup page's site an earlier run left (with its setup code) off.
  admin_vhost_enable
  retire_setup_files
  if nginx -t >/dev/null 2>&1; then
    ok "nginx config valid"
  else
    nginx -t || true
    warn "nginx config test failed — review above."
  fi
fi
end_stage services

# ---------------------------------------------------------------------------
# 12b. Initial production build (.next-prod)
# ---------------------------------------------------------------------------
# admin.service serves a prebuilt app (server.mjs in production). Produce
# .next-prod with the prod basePath baked in (NEXT_PUBLIC_* is inlined at build
# time). On later deploys the admin UI's Deploy button (admin-ctl) rebuilds this.
# The first build on a fresh box occasionally fails transiently (native
# toolchain warmup under load); a failed/partial build leaves admin.service
# crash-looping, so we log the output, retry once, and verify BUILD_ID exists.
log "Building admin for production (.next-prod)"
begin_stage build
BUILD_LOG=/var/log/genie-admin-build.log
BUILD_ENV="APP_BASE_PATH=/admin NEXT_PUBLIC_BASE_PATH=/admin APP_DIST_DIR=.next-prod NODE_ENV=production"
# Clean stale build dirs first. tsconfig.json includes the sibling instance's
# generated types (.next-dev/.next-prod), so a prod build type-checks whatever
# is on disk — a stale .next-dev (e.g. copied in, or from a prior run) makes
# `next build` fail with TS2307. These dirs are gitignored (a fresh clone has
# none); remove any that a reused tree carries. Leave .next-dev alone if the dev
# instance is actively running (it keeps its own copy fresh).
rm -rf "$INSTALL_DIR/admin/.next" "$INSTALL_DIR/admin/.next-prod"
systemctl is-active --quiet admin-dev.service || rm -rf "$INSTALL_DIR/admin/.next-dev"
build_prod() { as_genie "$INSTALL_DIR/admin" "$BUILD_ENV npm run build" >"$BUILD_LOG" 2>&1; }
built=0
if build_prod; then built=1; else
  warn "next build failed — retrying once (log: $BUILD_LOG)"
  sleep 2
  build_prod && built=1
fi
if [[ "$built" == 1 && -f "$INSTALL_DIR/admin/.next-prod/BUILD_ID" ]]; then
  ok "production build complete (.next-prod)"
  end_stage build
else
  stage build failed
  warn "next build did not produce a usable .next-prod; admin.service"
  warn "  will crash-loop until it succeeds. Log: $BUILD_LOG"
  warn "  retry: cd $INSTALL_DIR/admin && $BUILD_ENV npm run build"
  # Don't proceed to start a crash-looping admin behind a torn-down setup UI —
  # leave the setup page showing the failed build so the operator can see it.
  [[ "$SETUP_UI" == "1" ]] && { warn "See $BUILD_LOG for the build error."; exit 1; }
fi

# ---------------------------------------------------------------------------
# 13. Enable + start services
# ---------------------------------------------------------------------------
if [[ "$START_SERVICES" == "1" ]]; then
  log "Enabling and starting services"
  begin_stage start
  # admin-dev.service is on-demand by default (launched via admin-ctl). It joins
  # the enabled/started set only when daemonisation was requested (START_DEV=1).
  UNITS=(admin.service)
  [[ "$START_DEV" == "1" ]] && UNITS+=(admin-dev.service)
  [[ -f "$STATS_GLOBAL/dist/daemon.js" ]] && UNITS+=(genie-stats.service)
  [[ -f /etc/systemd/system/code-server.service ]] && UNITS+=(code-server.service)
  systemctl enable "${UNITS[@]}" >/dev/null 2>&1 || true
  systemctl restart "${UNITS[@]}" || warn "Some services failed to start; check journalctl."

  # Wait for the prod app (:3002) to actually serve before declaring readiness.
  admin_ready=0
  for _ in $(seq 1 60); do
    code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3002/admin/login 2>/dev/null || true)"
    [[ "$code" == "200" || "$code" == "307" || "$code" == "302" ]] && { admin_ready=1; break; }
    sleep 2
  done
  if [[ "$admin_ready" == 1 ]]; then ok "admin is serving on :3002"; end_stage start
  else warn "admin.service did not become ready on :3002 (see journalctl -u admin.service)"; stage start failed; fi

  # code-server is a nice-to-have: report, but don't fail the install over it.
  if [[ -f /etc/systemd/system/code-server.service ]]; then
    vscode_ready=0
    for _ in $(seq 1 30); do
      curl -s -o /dev/null "http://127.0.0.1:$CODE_SERVER_PORT/healthz" 2>/dev/null && { vscode_ready=1; break; }
      sleep 1
    done
    if [[ "$vscode_ready" == 1 ]]; then ok "code-server is serving on 127.0.0.1:$CODE_SERVER_PORT (/vscode/)"
    else warn "code-server did not come up on :$CODE_SERVER_PORT (see /var/log/code-server.log)"; fi
  fi

  # Handoff: flip nginx from the setup UI to the admin vhost, then retire the
  # setup server. The setup page detects the swap (its status endpoint goes away)
  # and redirects the operator to /admin. Non-UI installs just (re)load nginx.
  if [[ "$SETUP_UI" == "1" ]]; then
    if [[ "$admin_ready" != 1 ]]; then
      # Don't tear down the setup UI onto a dead admin — leave it up showing the
      # failed 'start' stage so the operator can see and diagnose it.
      warn "admin did not come up; leaving the setup UI showing the failure."
      exit 1
    fi
    hand_over
  else
    systemctl reload nginx 2>/dev/null || systemctl restart nginx || true
    if [[ "$admin_ready" != 1 ]]; then
      SELFCHECK_FAIL="The admin didn't come up on :3002 (journalctl -u admin.service)."; selfcheck_fail
    fi
    self_check
  fi
  ok "started: ${UNITS[*]}"
else
  warn "START_SERVICES=0 — units installed but not started (no self-check)."
fi

# ---------------------------------------------------------------------------
# 14. Summary
# ---------------------------------------------------------------------------
echo
log "Setup complete."
cat <<EOF

  Install dir : $INSTALL_DIR
  Run as user : $GENIE_USER
  Public host : $PUBLIC_HOST
  DB          : postgresql://$DB_USER:***@localhost:5432/$DB_NAME
  Admin login : $ADMIN_USER / (see admin/.env.local)

  Admin URLs  : /admin      → PROD (server.mjs, :3002, .next-prod)
                /admin-dev  → DEV  (server.mjs in dev mode, :3003) — $([[ "$START_DEV" == "1" ]] && echo 'daemonised (on boot)' || echo 'on-demand via the UI/admin-ctl')
$([[ -f /etc/systemd/system/code-server.service ]] && echo "                /vscode/    → code-server (:$CODE_SERVER_PORT) — behind the admin login (deploy/code-server.sh)")

  Verify:
    systemctl is-active admin.service genie-stats.service postgresql nginx
    curl -s -o /dev/null -w '%{http_code}\\n' http://127.0.0.1:3000/            # -> 302
    curl -s -o /dev/null -w '%{http_code}\\n' http://127.0.0.1:3000/admin/login # -> 200
    sudo -u $GENIE_USER sudo -n admin-ctl status                               # prod/dev/deploy
    sudo -u $GENIE_USER sudo -n admin-ctl dev-start                            # bring up /admin-dev

  Secrets written to: $INSTALL_DIR/admin/.env.local  (chmod 600)
  MCP token:          edit $INSTALL_DIR/.mcp.json if it says REPLACE_WITH_...
EOF

#!/usr/bin/env bash
#
# box-guard.sh — the admin keeps running when the box runs out of memory (or CPU).
#
# Run by deploy/install.sh with the units, and on its own on a box already installed (idempotent, no restart of
# the admin or of anyone's terminal):
#
#   sudo /opt/project/deploy/box-guard.sh
#
# Knobs: INSTALL_OOMD=0 skips systemd-oomd (an apt install), GUARD_DOCKER=0 leaves Docker alone (a daemon restart),
# GUARD_LIVE=0 leaves the running user managers as they are (their oom_score_adj, a daemon-reexec).
#
# Why: an agent's job, a browser test or a dev server that grows past what the box has free ends in the kernel's OOM
# killer, which picks ONE process by size and standing, anywhere on the box. On 2026-12-06 it picked, in turn, a job
# inside admin.service's cgroup (systemd then restarted the admin over it), and genie's systemd user manager (systemd
# gives it oom_score_adj 100, "take me first"), which took every project's app with it and needed root to bring
# back. What this does, in layers (deploy/README.md, "Box guard"):
#
#   1. user.slice — every terminal and agent pane, every project's app and job (genie's user manager) and every SSH
#      session — is capped at the box's RAM less a reserve. What runs there can then only exhaust its own cgroup: the
#      kernel kills the largest process IN IT, and the admin, nginx and PostgreSQL in system.slice never come up.
#      Docker containers go to spiridus-containers.slice (a quarter of RAM); code-server gets 3G.
#   2. The OOM killer's order, for when it still runs box-wide: the admin (OOMScoreAdjust in admin.service) and
#      genie's user manager go last, at -900; what they start goes at the box's normal 0 (DefaultOOMScoreAdjust for
#      the manager's services, admin/src/lib/oom-shield.mjs for the admin's children).
#   3. The admin's working set is protected from reclaim (MemoryMin/MemoryLow in admin.service; a cgroup's
#      protection is bounded by its parents', so system.slice carries the same).
#   4. systemd-oomd (installed here, INSTALL_OOMD=0 to skip): when memory pressure under genie's user manager stays
#      high — the thrashing that comes before the OOM killer — it kills the scope (one pane, one app) behind it.
#
# The admin's own settings are in its unit (admin/ops/admin.service) and apply at its next restart (a deploy).
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

GENIE_USER="${GENIE_USER:-genie}"
INSTALL_OOMD="${INSTALL_OOMD:-1}"
GUARD_DOCKER="${GUARD_DOCKER:-1}"
GUARD_LIVE="${GUARD_LIVE:-1}"

log()  { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✔\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m⚠\033[0m %s\n' "$*"; }
die()  { printf '  \033[31m✖\033[0m %s\n' "$*" >&2; exit 1; }

[[ "$(id -u)" == 0 ]] || die "run as root (sudo)"
[[ "$(stat -fc %T /sys/fs/cgroup 2>/dev/null)" == cgroup2fs ]] || die "needs cgroup v2 (unified hierarchy)"

# --- Sizes: RAM less a reserve for system.slice (the admin and its deploy's build, PostgreSQL, nginx, dockerd) ---
RAM_MB=$(( $(awk '/^MemTotal:/ {print $2}' /proc/meminfo) / 1024 ))
RESERVE_MB=$(( RAM_MB / 4 )); (( RESERVE_MB < 4096 )) && RESERVE_MB=4096
USER_MAX_MB=$(( RAM_MB - RESERVE_MB ))
CONTAINERS_MAX_MB=$(( RAM_MB / 4 ))
(( USER_MAX_MB > 1024 )) || die "only ${RAM_MB} MB of RAM: no room to split"

log "Box guard: ${RAM_MB} MB of RAM; user.slice capped at ${USER_MAX_MB} MB, containers at ${CONTAINERS_MAX_MB} MB"

# --- 1. Caps ---------------------------------------------------------------------------------------------------
mkdir -p /etc/systemd/system/user.slice.d /etc/systemd/system/system.slice.d /etc/systemd/system/user@.service.d \
         /etc/systemd/user.conf.d
cat > /etc/systemd/system/user.slice.d/box-guard.conf <<CONF
# deploy/box-guard.sh: everything run by a user (genie's user manager: every terminal and agent pane, every
# project's app and job; SSH sessions) shares this cap, ${RESERVE_MB} MB under the box's RAM. Running out here kills
# the largest process in here, not the admin.
[Slice]
MemoryMax=${USER_MAX_MB}M
CONF
cat > /etc/systemd/system/system.slice.d/box-guard.conf <<'CONF'
# deploy/box-guard.sh: admin.service's MemoryMin/MemoryLow are bounded by its parent's, so the same here (only the
# admin claims it).
[Slice]
MemoryMin=512M
MemoryLow=1G
CONF
cat > /etc/systemd/system/spiridus-containers.slice <<CONF
# deploy/box-guard.sh: where Docker puts every container (cgroup-parent in /etc/docker/daemon.json), capped.
[Unit]
Description=Docker containers (capped by deploy/box-guard.sh)
Before=slices.target

[Slice]
MemoryMax=${CONTAINERS_MAX_MB}M
CONF
if [[ -f /etc/systemd/system/code-server.service ]]; then
  mkdir -p /etc/systemd/system/code-server.service.d
  cat > /etc/systemd/system/code-server.service.d/box-guard.conf <<'CONF'
# deploy/box-guard.sh: VS Code's extension hosts can grow without bound; past this, its largest process goes.
[Service]
MemoryMax=3G
CONF
fi
ok "caps written (user.slice, spiridus-containers.slice$([[ -f /etc/systemd/system/code-server.service ]] && echo ', code-server'))"

# --- 2. The OOM killer's order ---------------------------------------------------------------------------------
cat > /etc/systemd/system/user@.service.d/box-guard.conf <<'CONF'
# deploy/box-guard.sh: a user's systemd manager is the parent of every scope its user runs (the agents' panes, the
# projects' apps). systemd's own default gives it oom_score_adj 100: the kernel read that as "take me first" on
# 2026-12-06 and killed it, and every app with it. Last instead, with the admin; what it starts stays at 0
# (DefaultOOMScoreAdjust in user.conf.d). ManagedOOM*: systemd-oomd, when installed, kills the scope under it with
# the highest memory pressure once the manager's stays over the limit (the thrashing before the OOM killer).
[Service]
OOMScoreAdjust=-900
ManagedOOMMemoryPressure=kill
ManagedOOMMemoryPressureLimit=50%
CONF
cat > /etc/systemd/user.conf.d/box-guard.conf <<'CONF'
# deploy/box-guard.sh: services a user's manager starts (dbus, portals, systemd-run --user) don't inherit its -900.
[Manager]
DefaultOOMScoreAdjust=0
CONF
ok "user managers go last (-900), what they start at 0"

# --- 4. systemd-oomd (optional) --------------------------------------------------------------------------------
if [[ "$INSTALL_OOMD" == 1 ]]; then
  if ! command -v systemd-oomd >/dev/null 2>&1 && [[ ! -x /usr/lib/systemd/systemd-oomd ]]; then
    if command -v apt-get >/dev/null 2>&1; then
      log "Installing systemd-oomd"
      DEBIAN_FRONTEND=noninteractive apt-get install -y -qq systemd-oomd >/dev/null 2>&1 \
        || warn "apt-get install systemd-oomd failed (no network?): the caps and the order above stand on their own"
    else
      warn "no apt-get: install systemd-oomd yourself, or INSTALL_OOMD=0"
    fi
  fi
  if [[ -x /usr/lib/systemd/systemd-oomd ]]; then
    mkdir -p /etc/systemd/oomd.conf.d
    cat > /etc/systemd/oomd.conf.d/box-guard.conf <<'CONF'
# deploy/box-guard.sh: how long a cgroup's memory pressure stays over its limit before oomd acts (default 30 s).
[OOM]
DefaultMemoryPressureDurationSec=20s
CONF
    systemctl enable --now systemd-oomd >/dev/null 2>&1 && ok "systemd-oomd on (kills the busiest scope after 20 s over 50% pressure)" \
      || warn "systemd-oomd didn't start (journalctl -u systemd-oomd)"
  fi
fi

# --- Apply -----------------------------------------------------------------------------------------------------
systemctl daemon-reload
# A slice's drop-in reaches its cgroup on reload; where it doesn't (older systemd), set it for this boot too.
read -r applied < /sys/fs/cgroup/user.slice/memory.max || applied=
if [[ "$applied" != "$(( USER_MAX_MB * 1024 * 1024 ))" ]]; then
  systemctl set-property --runtime user.slice "MemoryMax=${USER_MAX_MB}M"
  systemctl set-property --runtime system.slice MemoryMin=512M MemoryLow=1G
fi
ok "user.slice memory.max = $(( $(cat /sys/fs/cgroup/user.slice/memory.max) / 1024 / 1024 )) MB"

# The running user managers: the unit's OOMScoreAdjust applies at their next start (a reboot: restarting one takes
# every scope under it). Set it on the live processes instead, and put what they started back to 0 where it still
# carries the old 100 (a service, sd-pam). Then reexec them for DefaultOOMScoreAdjust (keeps their scopes).
[[ "$GUARD_LIVE" == 1 ]] && for unit in $(systemctl list-units --type=service --state=active --plain --no-legend 'user@*.service' | awk '{print $1}'); do
  pid=$(systemctl show -p MainPID --value "$unit"); [[ "$pid" -gt 0 ]] || continue
  uid=${unit#user@}; uid=${uid%.service}
  echo -900 > "/proc/$pid/oom_score_adj"
  for child in $(pgrep -P "$pid" || true); do   # its (sd-pam) helper only: its services are what the loop below is for
    [[ "$(cat "/proc/$child/comm" 2>/dev/null)" == "(sd-pam)" ]] && { echo -900 > "/proc/$child/oom_score_adj" 2>/dev/null || true; }
  done
  cg="/sys/fs/cgroup/user.slice/user-${uid}.slice/${unit}"
  while read -r p; do
    [[ "$p" == "$pid" ]] && continue
    [[ "$(cat "/proc/$p/comm" 2>/dev/null)" == "(sd-pam)" ]] && continue
    adj=$(cat "/proc/$p/oom_score_adj" 2>/dev/null || echo 0)
    [[ "$adj" == 100 || "$adj" == -900 ]] && { echo 0 > "/proc/$p/oom_score_adj" 2>/dev/null || true; }
  done < <(cat "$cg"/cgroup.procs "$cg"/*/cgroup.procs "$cg"/*/*/cgroup.procs 2>/dev/null | sort -u)
  systemctl --user -M "$(id -nu "$uid")@" daemon-reexec >/dev/null 2>&1 || warn "$unit: daemon-reexec failed (DefaultOOMScoreAdjust applies at its next start)"
  ok "$unit (pid $pid) at -900"
done

# --- Docker: every container in the capped slice, and a daemon restart that keeps containers running -----------
if [[ "$GUARD_DOCKER" == 1 ]] && command -v docker >/dev/null 2>&1 && [[ -S /var/run/docker.sock ]]; then
  CONF=/etc/docker/daemon.json
  mkdir -p /etc/docker
  merge() { # merge <json fragment> into daemon.json
    python3 - "$CONF" "$1" <<'PY'
import json, sys, os
path, frag = sys.argv[1], json.loads(sys.argv[2])
cur = {}
if os.path.exists(path):
    with open(path) as f:
        text = f.read().strip()
        cur = json.loads(text) if text else {}
cur.update(frag)
with open(path, "w") as f:
    json.dump(cur, f, indent=2); f.write("\n")
PY
  }
  live=$(docker info --format '{{.LiveRestoreEnabled}}' 2>/dev/null || echo false)
  had_parent=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("cgroup-parent",""))' "$CONF" 2>/dev/null || true)
  if [[ "$live" != true ]]; then
    # live-restore is reloadable: on, containers outlive the daemon restart below
    merge '{"live-restore": true}'
    kill -HUP "$(systemctl show -p MainPID --value docker.service)" 2>/dev/null || true
    for _ in 1 2 3 4 5; do sleep 1; live=$(docker info --format '{{.LiveRestoreEnabled}}' 2>/dev/null || echo false); [[ "$live" == true ]] && break; done
  fi
  merge '{"cgroup-parent": "spiridus-containers.slice"}'
  if [[ "$had_parent" == "spiridus-containers.slice" ]]; then
    ok "docker: containers already go to spiridus-containers.slice"
  elif [[ "$live" == true ]]; then
    systemctl restart docker.service && ok "docker restarted: new containers go to spiridus-containers.slice (running ones stay where they are until recreated)"
  else
    warn "docker: live-restore didn't take; restart docker.service yourself to put new containers in spiridus-containers.slice"
  fi
fi

log "Done. The admin's own settings (admin/ops/admin.service) apply at its next restart."

#!/usr/bin/env bash
#
# code-server.sh — VS Code in the browser at /vscode/, behind the admin's login.
#
# Run by deploy/install.sh (INSTALL_CODE_SERVER=1, the default) and on its own on a box already installed, to add
# code-server after the fact or to repair it (idempotent: nothing already right is touched, a running code-server is
# not restarted unless its unit changed):
#
#   sudo /opt/project/deploy/code-server.sh
#
# What it does, in order:
#
#   1. Installs code-server (code-server's own installer, a .deb from GitHub releases, over IPv4) when the box has none.
#   2. Writes ~genie/.config/code-server/config.yaml when there is none: bound to 127.0.0.1:$CODE_SERVER_PORT, with no
#      password of its own (auth: none). Access is the admin's: nginx only lets a request through to it with a valid
#      admin session (auth_request against /admin/api/authcheck), and the Genie manager's own path to it is its signed
#      link over SSH; an admin session already gives a terminal as genie, so a second password gains nothing and costs
#      a second login. A config.yaml already there is kept as it is, password and all.
#   3. Writes /etc/systemd/system/code-server.service (the workspace is $INSTALL_DIR; the bind is pinned on the command
#      line so it always matches nginx, whatever config.yaml says), enables it and starts it (START=0: leaves starting
#      to the caller, as install.sh does), and waits for it to answer.
#   4. Adds the /vscode/ locations to the nginx site when they are missing, tests the config and reloads nginx
#      (WITH_NGINX=0: leaves nginx to the caller; install.sh writes the whole site itself and takes the block from
#      `code-server.sh --nginx-block`).
#
# Knobs: GENIE_USER (genie), INSTALL_DIR (/opt/project), CODE_SERVER_PORT (13337), ADMIN_PORT (3002, where the admin's
# authcheck answers), NGINX_SITE (/etc/nginx/sites-available/ft-admin), START (1), WITH_NGINX (1).
#
# Why a script of its own: the Genie manager installs a box with install.sh and later upgrades it in place without
# install.sh, and for a while it asked install.sh to leave code-server out; a box from then has an admin whose
# "VS Code" link gives 404. This puts it right on such a box, and the manager's re-apply runs it.

set -euo pipefail

GENIE_USER="${GENIE_USER:-genie}"
INSTALL_DIR="${INSTALL_DIR:-/opt/project}"
CODE_SERVER_PORT="${CODE_SERVER_PORT:-13337}"
ADMIN_PORT="${ADMIN_PORT:-3002}"
NGINX_SITE="${NGINX_SITE:-/etc/nginx/sites-available/ft-admin}"
START="${START:-1}"
WITH_NGINX="${WITH_NGINX:-1}"

UNIT=/etc/systemd/system/code-server.service
LOG_FILE=/var/log/code-server.log
SETUP_LOG=/var/log/code-server-setup.log

log()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m  ✓\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m  !\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

# The nginx locations for code-server, for the server block that serves /admin. Gated by the SAME admin session
# cookie as /admin: auth_request calls the admin app's /api/authcheck (200 with a valid admin_session cookie, 401
# otherwise), and a 401 bounces to the admin login. code-server 4.x emits relative URLs, so stripping the /vscode/
# prefix (trailing slash on proxy_pass) serves it under a subpath.
nginx_block() {
  cat <<EOF
    # code-server (VS Code in the browser) on 127.0.0.1:$CODE_SERVER_PORT, gated by
    # the admin session cookie (auth_request → /admin/api/authcheck). Written by
    # deploy/code-server.sh.
    location = /vscode { return 301 /vscode/; }
    location /vscode/ {
        auth_request /vscode-authcheck;
        error_page 401 = @vscode_login;
        proxy_pass http://127.0.0.1:$CODE_SERVER_PORT/;
    }
    location = /vscode-authcheck {
        internal;
        proxy_pass http://127.0.0.1:$ADMIN_PORT/admin/api/authcheck;
        proxy_pass_request_body off;
        proxy_set_header Content-Length "";
    }
    location @vscode_login {
        return 302 /admin/login;
    }
EOF
}

# Put the block into an nginx site file that lacks it: before the generated per-app routes (install.sh's site has
# that comment, then the include), else before the include itself, else before the server block's closing brace.
# Prints what it did; a site that already routes /vscode/ is left alone.
nginx_insert() {
  local site="$1" block tmp
  if grep -q 'location /vscode/' "$site"; then echo unchanged; return 0; fi
  block="$(mktemp)"; tmp="$(mktemp)"
  { nginx_block; echo; } > "$block"
  awk -v blockfile="$block" '
    function emit() { while ((getline line < blockfile) > 0) print line; close(blockfile); done = 1 }
    { lines[++n] = $0 }
    END {
      for (i = 1; i <= n; i++) if (lines[i] ~ /^[[:space:]]*# Per-app live routes/) { at = i; break }
      if (!at) for (i = 1; i <= n; i++) if (lines[i] ~ /^[[:space:]]*include .*projects\.conf;/) { at = i; break }
      if (!at) for (i = n; i >= 1; i--) if (lines[i] ~ /^}[[:space:]]*$/) { at = i; break }
      for (i = 1; i <= n; i++) { if (i == at) emit(); print lines[i] }
      if (!done) emit()
    }
  ' "$site" > "$tmp"
  rm -f "$block"
  if ! grep -q 'location /vscode/' "$tmp"; then rm -f "$tmp"; echo failed; return 1; fi
  cat "$tmp" > "$site"; rm -f "$tmp"
  echo added
}

main() {
  if [[ "${1:-}" == "--nginx-block" ]]; then nginx_block; exit 0; fi
  [[ "$(id -u)" -eq 0 ]] || die "Run as root (sudo $0)."
  id "$GENIE_USER" >/dev/null 2>&1 || die "no user $GENIE_USER: install the box first (deploy/install.sh)."
  [[ -d "$INSTALL_DIR" ]] || die "no $INSTALL_DIR: install the box first (deploy/install.sh)."
  local home; home="$(getent passwd "$GENIE_USER" | cut -d: -f6)"

  # 1. The binary
  if command -v code-server >/dev/null; then
    ok "code-server present ($(code-server --version 2>/dev/null | head -1 | awk '{print $1}'))"
  else
    log "Installing code-server (its installer, ~100 MB from GitHub releases; the output in $SETUP_LOG)"
    # IPv4: the .deb comes from GitHub releases, which some boxes' IPv6 never reaches.
    if curl -4 -fsSL https://code-server.dev/install.sh | sh >>"$SETUP_LOG" 2>&1 && command -v code-server >/dev/null; then
      ok "code-server installed ($(code-server --version 2>/dev/null | head -1 | awk '{print $1}'))"
    else
      die "code-server's installer failed (see $SETUP_LOG); nothing else changed."
    fi
  fi

  # 2. Its config: localhost-only, no password of its own (see the header)
  local cfg="$home/.config/code-server/config.yaml"
  if [[ -s "$cfg" ]]; then
    ok "config.yaml kept as it is ($(awk '/^auth:/{print "auth: " $2}' "$cfg" | head -1))"
    grep -q "^auth: password" "$cfg" && warn "code-server asks for its own password too (in $cfg); 'auth: none' there leaves the admin's login as the only one."
  else
    [[ -d "$home/.config" ]] || install -d -o "$GENIE_USER" -g "$GENIE_USER" "$home/.config"
    install -d -o "$GENIE_USER" -g "$GENIE_USER" -m 700 "$home/.config/code-server"
    printf 'bind-addr: 127.0.0.1:%s\nauth: none\ncert: false\n' "$CODE_SERVER_PORT" > "$cfg"
    chown "$GENIE_USER":"$GENIE_USER" "$cfg"; chmod 600 "$cfg"
    ok "config.yaml written (127.0.0.1:$CODE_SERVER_PORT, auth: none behind the admin's login)"
  fi

  # systemd's append: needs the file writable by the service's user.
  touch "$LOG_FILE"; chown "$GENIE_USER":"$GENIE_USER" "$LOG_FILE"; chmod 644 "$LOG_FILE"

  # 3. The unit
  local unit_text unit_changed=0
  unit_text="$(cat <<EOF
[Unit]
Description=code-server — VS Code in the browser (Genie)
After=network.target

[Service]
Type=simple
User=$GENIE_USER
WorkingDirectory=$INSTALL_DIR
ExecStart=$(command -v code-server) --bind-addr 127.0.0.1:$CODE_SERVER_PORT $INSTALL_DIR
Restart=on-failure
RestartSec=5
KillMode=mixed
StandardOutput=append:$LOG_FILE
StandardError=append:$LOG_FILE

[Install]
WantedBy=multi-user.target
EOF
)"
  if [[ -f "$UNIT" ]] && [[ "$(cat "$UNIT")" == "$unit_text" ]]; then
    ok "code-server.service as it should be"
  else
    printf '%s\n' "$unit_text" > "$UNIT"
    unit_changed=1
    ok "code-server.service written (127.0.0.1:$CODE_SERVER_PORT, workspace $INSTALL_DIR)"
  fi
  systemctl daemon-reload

  if [[ "$START" == "1" ]]; then
    systemctl enable code-server.service >/dev/null 2>&1 || true
    if [[ "$unit_changed" == 1 ]] || ! systemctl is-active --quiet code-server.service; then
      systemctl restart code-server.service || warn "code-server.service did not start (journalctl -u code-server, $LOG_FILE)"
    fi
    local up=0
    for _ in $(seq 1 30); do
      curl -s -o /dev/null "http://127.0.0.1:$CODE_SERVER_PORT/healthz" 2>/dev/null && { up=1; break; }
      sleep 1
    done
    if [[ "$up" == 1 ]]; then ok "code-server answers on 127.0.0.1:$CODE_SERVER_PORT"
    else warn "code-server does not answer on 127.0.0.1:$CODE_SERVER_PORT yet (see $LOG_FILE)"; fi
  fi

  # 4. nginx
  if [[ "$WITH_NGINX" == "1" ]]; then
    if [[ ! -f "$NGINX_SITE" ]]; then
      warn "no nginx site at $NGINX_SITE: install.sh writes it, with the /vscode/ route, once the box is installed."
    else
      local backup; backup="$(mktemp)"; cat "$NGINX_SITE" > "$backup"
      case "$(nginx_insert "$NGINX_SITE")" in
        unchanged) ok "nginx already routes /vscode/ ($NGINX_SITE)";;
        added)
          if nginx -t >/dev/null 2>&1; then
            systemctl reload nginx && ok "nginx routes /vscode/ to 127.0.0.1:$CODE_SERVER_PORT behind the admin's login" \
              || warn "nginx did not reload (systemctl status nginx)"
          else
            cat "$backup" > "$NGINX_SITE"
            nginx -t 2>&1 | sed 's/^/    /' || true
            warn "nginx refused the site with the /vscode/ block, so it was put back as it was."
          fi;;
        *) warn "could not find where to put the /vscode/ block in $NGINX_SITE; it is unchanged. The block: $0 --nginx-block";;
      esac
      rm -f "$backup"
    fi
  fi

  echo
  echo "  /vscode/ → code-server (127.0.0.1:$CODE_SERVER_PORT), after the admin login. Workspace: $INSTALL_DIR. Logs: $LOG_FILE"
}

[[ "${BASH_SOURCE[0]}" == "$0" ]] && main "$@"

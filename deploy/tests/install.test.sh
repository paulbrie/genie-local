#!/usr/bin/env bash
#
# install.test.sh — deploy/install.sh's run control in a sandbox: no root, nothing outside a temp folder.
#
#   bash deploy/tests/install.test.sh
#
# install.sh is sourced for its functions (it returns before its first step when sourced) by a small harness that
# runs them as the installer's main flow does: claim the run, set the traps, section 2b (public_host_step), a step,
# section 8 (write_env_local). SETUP_DIR, nginx's folders (NGINX_DIR), the state folder, the log and admin.service
# are in a temp folder; nginx and systemctl are stubbed; the setup page is the real setup-server.mjs, started as
# install.sh starts it (setsid), on a free port. The detached run is exercised for real with the user's systemd
# (systemd-run --user, INSTALL_SYSTEMD_USER=1) and with setsid, around a stand-in installer that starts as
# install.sh's detached run does (settings file, log, pid file, traps) and then just logs a few steps.
#
# Not reached here: root, /etc, the system's systemd (a system unit; `systemctl show` read by another user), a real
# nginx (the genie-setup site's 503 fallback is checked as text only), apt, PostgreSQL, an SSH session's cgroup.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_SH="$(cd "$HERE/.." && pwd)/install.sh"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/install-test.XXXXXX")"
HARNESS="$ROOT/harness.sh"
STARTED=()          # pids this test started, stopped at the end
UNITS=()            # user units it started
PASS=0 FAIL=0

pass() { PASS=$((PASS + 1)); printf '  ok    %s\n' "$*"; }
fail() { FAIL=$((FAIL + 1)); printf '  FAIL  %s\n' "$*"; }
check() { local what="$1"; shift; if "$@"; then pass "$what"; else fail "$what"; fi; }
section() { printf '\n%s\n' "$*"; }

cleanup() {
  local p u
  for u in "${UNITS[@]}"; do systemctl --user stop "$u" >/dev/null 2>&1 || true; done
  for p in "${STARTED[@]}"; do kill -KILL "$p" 2>/dev/null || true; done
  # setup pages started by a harness: anything still running node from this deploy folder with our ports
  for p in $(pgrep -f "$(dirname "$INSTALL_SH")/setup-server.mjs" || true); do
    if tr '\0' '\n' < "/proc/$p/environ" 2>/dev/null | grep -q "^SETUP_HOST_FILE=$ROOT/"; then kill -KILL "$p" 2>/dev/null || true; fi
  done
  rm -rf "$ROOT"
}
trap cleanup EXIT

free_port() { local p; while :; do p=$((20000 + RANDOM % 40000)); [[ -z "$(ss -ltnH "sport = :$p")" ]] && { echo "$p"; return; }; done; }
port_free() { [[ -z "$(ss -ltnH "sport = :$SETUP_PORT")" ]]; }
status() { curl -s "http://127.0.0.1:$SETUP_PORT/setup/status"; }
jq_() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=process.argv[1].split(".").reduce((o,k)=>o?.[k],JSON.parse(s));console.log(typeof v==="object"?JSON.stringify(v):String(v))})' "$1"; }
state() { status | jq_ state; }
wait_until() {      # wait_until <seconds> <command...>
  local n=$(( $1 * 10 )); shift
  while (( n-- > 0 )); do "$@" && return 0; sleep 0.1; done
  return 1
}
page_up() { [[ "$(status | jq_ state 2>/dev/null)" =~ ^[a-z-]+$ ]]; }
exit_file_is() { [[ "$(cat "$INSTALL_STATE_DIR/exit" 2>/dev/null)" == "$1 $2" ]]; }
alive() { kill -0 "$1" 2>/dev/null; }
not() { ! "$@"; }
eq() { [[ "$1" == "$2" ]]; }
has() { grep -q -- "$1" <<< "$2"; }            # has <regex> <text>
hasF() { grep -qF -- "$1" <<< "$2"; }          # hasF <string> <text>
file_has() { grep -q -- "$1" "$2" 2>/dev/null; }

new_sandbox() {     # fresh folders and a free port, exported for the harness and for install.sh's config
  T="$(mktemp -d "$ROOT/s.XXXX")"
  export T SETUP_DIR="$T/setup" NGINX_DIR="$T/nginx" INSTALL_DIR="$T/opt" INSTALL_STATE_DIR="$T/run"
  export INSTALL_LOG="$T/install.log" ADMIN_UNIT_FILE="$T/admin.service" SETUP_PORT
  SETUP_PORT="$(free_port)"
  export GENIE_USER; GENIE_USER="$(id -un)"
  export INSTALL_DETACH_VIA=setsid SETUP_LINGER_SEC=3600 SETUP_CHECK_MS=200 PUBLIC_HOST="" HOLD=30
  unset ADMIN_USER ADMIN_PASSWORD START_DEV INSTALL_SYSTEMD_USER INSTALL_UNIT TEE TRUSTED_PROXIES
  mkdir -p "$NGINX_DIR/sites-available" "$NGINX_DIR/sites-enabled" "$NGINX_DIR/conf.d" "$INSTALL_DIR/admin"
  echo '# the admin site (section 12)' > "$NGINX_DIR/sites-available/ft-admin"
  unset FAKE_EXECSTART FAKE_NGINX_T FAKE_NGINX_BAD_ADMIN SELFCHECK_ADMIN_URL SELFCHECK_SITE_URL
}
confirmed_setup_dir() {   # an earlier run's setup folder: the host confirmed, the login chosen
  ( umask 077; mkdir -p "$SETUP_DIR" )
  printf 'box.example.com\n' > "$SETUP_DIR/host"
  printf 'paul\n' > "$SETUP_DIR/admin-user"
  ( umask 077; printf 'Secret123!\n' > "$SETUP_DIR/admin-pass" )
  printf '1\n' > "$SETUP_DIR/start-dev"
  printf 'host|done\ndeps|failed\ninstaller|failed|exit 129 (SIGHUP) during: Ensuring user\n' > "$SETUP_DIR/progress"
}
confirm_host() {    # what a person does on the setup page
  curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$SETUP_PORT/setup/confirm" \
    --data-urlencode "token=$(cat "$INSTALL_DIR/setup-code.txt")" --data-urlencode host=box.example.com \
    --data-urlencode username=paul --data-urlencode 'password=Secret123!' --data-urlencode 'password2=Secret123!' \
    --data-urlencode startdev=1
}

cat > "$HARNESS" <<EOF
#!/usr/bin/env bash
# install.sh's functions in the order its main flow runs them; nginx and systemctl stubbed.
source "$INSTALL_SH"
nginx() {
  if [[ -n "\${FAKE_NGINX_BAD_ADMIN:-}" && -e "\$NGINX_DIR/sites-enabled/ft-admin" ]]; then echo 'nginx: [emerg] in ft-admin' >&2; return 1; fi
  [[ -z "\${FAKE_NGINX_T:-}" ]] || printf '%s\n' "\$FAKE_NGINX_T" >&2
  return 0
}
systemctl() { if [[ "\$1" == show ]]; then printf '%s\n' "\${FAKE_EXECSTART:-}"; fi; return 0; }
claim_run
if [[ "\${TEE:-0}" == 1 ]]; then log_to_file_too; fi
install_traps
case "\$1" in
  page)       # section 2b, the next step, then a long one (a signal ends it)
    public_host_step
    log "Ensuring user '\$GENIE_USER'"
    printf '%s %s\n' "\${PUBLIC_HOST:-none}" "\$SETUP_UI" > "\$T/after-host"
    sleep "\$HOLD" ;;
  page-fail)  # section 2b, then an error under set -e
    public_host_step
    log "Ensuring user 'genie'"
    false ;;
  page-env)   # section 2b, then section 8; ends well
    public_host_step
    if [[ -e "\$ADMIN_PASS_FILE" ]]; then echo kept > "\$T/pass-before"; fi
    DB_PASSWORD=dbpw write_env_local
    if [[ ! -e "\$ADMIN_PASS_FILE" ]]; then echo gone > "\$T/pass-after"; fi ;;
  lines)      # 40 lines over 2 s
    for i in \$(seq 1 40); do log "line \$i"; sleep 0.05; done ;;
  handover)   # section 2b (resumed), then section 13's end with the setup page: self-check and hand-over
    public_host_step
    begin_stage start; end_stage start
    hand_over ;;
  orphan)     # start a setup page, then die as kill -9 would: no trap, the page left behind (2026-12-18)
    SETUP_UI=1; prepare_setup_dir; load_setup_token
    write_pidfile "\$INSTALLER_PID_FILE" "\$\$"
    start_wizard || exit 9
    kill -KILL \$\$ ;;
esac
EOF

# ----------------------------------------------------------------------------------------------------------------
section "a. killed by HUP while waiting for the host"
new_sandbox
bash "$HARNESS" page > "$T/out" 2>&1 & hp=$!; STARTED+=("$hp")
check "the setup page comes up and waits for the host" wait_until 10 page_up
check "  its state: awaiting-host" [ "$(state)" == awaiting-host ]
wait_until 5 test -s "$SETUP_DIR/wizard.pid"
kill -HUP "$hp"; wait "$hp"; rc=$?
check "the installer ends with 129 (SIGHUP)" [ "$rc" -eq 129 ]
check "the host stage is marked failed" grep -qx 'host|failed' "$SETUP_DIR/progress"
check "how it ended, with the step it was on" grep -qx "installer|failed|exit 129 (SIGHUP) during: Bringing up the setup UI (nginx :3000 → setup server :$SETUP_PORT)" "$SETUP_DIR/progress"
check "the setup page is stopped (nobody had confirmed the host)" wait_until 5 port_free
check "the exit code is recorded for a follower" exit_file_is "$hp" 129
check "the log says what to run again" grep -q "Run it again: sudo bash $INSTALL_SH" "$T/out"

section "a. killed by HUP after the host was confirmed; the page shows it, then goes by itself"
new_sandbox
export SETUP_LINGER_SEC=2
bash "$HARNESS" page > "$T/out" 2>&1 & hp=$!; STARTED+=("$hp")
wait_until 10 page_up
check "a person confirms the host (200)" [ "$(confirm_host)" == 200 ]
check "the installer goes on to its next step" wait_until 5 test -s "$T/after-host"
check "  state: installing" [ "$(state)" == installing ]
kill -HUP "$hp"; wait "$hp"; rc=$?
check "the installer ends with 129" [ "$rc" -eq 129 ]
check "the failure is put on the next stage (deps), not left pending" grep -qx 'deps|failed' "$SETUP_DIR/progress"
check "with the step's name" grep -qx "installer|failed|exit 129 (SIGHUP) during: Ensuring user '$GENIE_USER'" "$SETUP_DIR/progress"
s="$(status)"
check "/setup/status: failed, at deps, installer not running" [ "$(jq_ state <<< "$s") $(jq_ current <<< "$s") $(jq_ installer.running <<< "$s")" == "failed deps false" ]
check "  its message names the re-run and the log" has "not running.*bash $INSTALL_SH.*$INSTALL_LOG" "$(jq_ message <<< "$s")"
html="$(curl -s "http://127.0.0.1:$SETUP_PORT/")"
check "the page says so in its HTML (data-state, banner)" has 'data-state="failed"' "$html"
check "  and nowhere 'Admin is ready'" not has "Admin is ready" "$html"
check "the chosen password is kept for the next run (0600)" [ "$(stat -c %a "$SETUP_DIR/admin-pass" 2>/dev/null)" == 600 ]
check "the page ends by itself once the linger is over" wait_until 8 port_free

section "c. a re-run resumes: no person needed, the password kept until .env.local holds it"
export SETUP_LINGER_SEC=3600
bash "$HARNESS" page-env > "$T/out2" 2>&1; rc=$?
check "it ends well (0)" [ "$rc" -eq 0 ]
check "it said it resumed" file_has 'resuming' "$T/out2"
check "  and asked nobody" not file_has 'ACTION REQUIRED' "$T/out2"
check "the password was still there before section 8" test -s "$T/pass-before"
check "and gone after it" test -s "$T/pass-after"
check ".env.local holds the login chosen on the page" eq "$(grep -E '^ADMIN_(USER|PASSWORD)=' "$INSTALL_DIR/admin/.env.local" | tr '\n' ' ')" "ADMIN_USER=paul ADMIN_PASSWORD=Secret123! "
check "  0600" eq "$(stat -c %a "$INSTALL_DIR/admin/.env.local")" 600
check "a successful run stops its page and clears the setup folder" not test -e "$SETUP_DIR"
check "  (port free)" port_free

section "c. resume details"
new_sandbox; confirmed_setup_dir
out="$( source "$INSTALL_SH"; SETUP_UI=1; prepare_setup_dir >/dev/null; adopt_setup_values ui >/dev/null
        echo "$RESUMED|$(cat "$SETUP_PROGRESS")|$ADMIN_USER|$ADMIN_PASSWORD|$START_DEV|$(stat -c %a "$SETUP_DIR")" )"
check "a confirmed host is resumed, its progress starts over from 'host done', the login adopted" [ "$out" == "1|host|done|paul|Secret123!|1|700" ]
new_sandbox; confirmed_setup_dir; chmod 0777 "$SETUP_DIR"
out="$( source "$INSTALL_SH"; prepare_setup_dir >/dev/null; echo "$RESUMED|$(ls -A "$SETUP_DIR" | wc -l)|$(stat -c %a "$SETUP_DIR")" )"
check "a setup folder others can write is not trusted: started afresh, 0700" [ "$out" == "0|0|700" ]
new_sandbox; confirmed_setup_dir
out="$( export PUBLIC_HOST=other.example.com ADMIN_USER=ops; source "$INSTALL_SH"; adopt_setup_values fill >/dev/null; echo "$ADMIN_USER|$ADMIN_PASSWORD|$START_DEV" )"
check "without the page (PUBLIC_HOST given) it fills in only what wasn't given" [ "$out" == "ops|Secret123!|1" ]
new_sandbox; confirmed_setup_dir
printf 'ADMIN_USER=admin\nADMIN_PASSWORD=Earlier1\n' > "$INSTALL_DIR/admin/.env.local"
out="$( source "$INSTALL_SH"; write_env_local 2>&1; if test -e "$ADMIN_PASS_FILE"; then echo still-there; fi )"
check "an .env.local from before is left as it is, with a warning" has "isn't the one in" "$out"
check "  and the chosen password goes" not has still-there "$out"
check "  the file unchanged" eq "$(cat "$INSTALL_DIR/admin/.env.local")" "$(printf 'ADMIN_USER=admin\nADMIN_PASSWORD=Earlier1')"

section "a. an error under set -e after the host was confirmed"
new_sandbox; confirmed_setup_dir
bash "$HARNESS" page-fail > "$T/out" 2>&1; rc=$?
check "it ends with 1" [ "$rc" -eq 1 ]
check "deps failed" grep -qx 'deps|failed' "$SETUP_DIR/progress"
check "  with the step" grep -qx "installer|failed|exit 1 during: Ensuring user 'genie'" "$SETUP_DIR/progress"
check "the page stays up to show it (state failed)" [ "$(state)" == failed ]
( source "$INSTALL_SH"; stop_wizard )

section "a. its own output closed mid-run (a dead pipe, a killed tee)"
new_sandbox
TEE=1 bash "$HARNESS" lines | head -n 2 > /dev/null; rc="${PIPESTATUS[0]}"
check "in the foreground with the log tee: it goes on and ends well (0)" [ "$rc" -eq 0 ]
check "  every line is in the log" [ "$(grep -c 'line [0-9]' "$INSTALL_LOG")" -eq 40 ]
check "  its exit code recorded" exit_file_is "$(cut -d' ' -f1 "$INSTALL_STATE_DIR/exit")" 0
new_sandbox
bash "$HARNESS" lines 2>/dev/null | head -n 2 > /dev/null; rc="${PIPESTATUS[0]}"
check "writing straight into the dead pipe instead: it ends at once ($rc), its code recorded" eq "$(cut -d' ' -f2 "$INSTALL_STATE_DIR/exit" 2>/dev/null)" "$rc"
check "  before its 40 lines" not eq "$rc" 0

section "c. a setup page an earlier run left"
new_sandbox
( bash "$HARNESS" orphan > "$T/out" 2>&1; true ) 2>/dev/null   # "Killed": expected
check "the installer died without its trap; its page still holds the port (as on 2026-12-18)" wait_until 5 page_up \
  || sed 's/^/        /' "$T/out"
check "  and says the installer is gone (stopped)" [ "$(state)" == stopped ]
out="$( source "$INSTALL_SH"; stop_stale_wizard 2>&1; echo "rc=$?" )"
check "the next run stops it, found by its pid file" has 'stopped the setup page an earlier run left (pid' "$out"
check "  (returns 0)" has 'rc=0' "$out"
check "  port free" port_free
new_sandbox
( umask 077; mkdir -p "$SETUP_DIR" )
SETUP_HOST_FILE="$SETUP_DIR/host" setsid node "$(dirname "$INSTALL_SH")/setup-server.mjs" > /dev/null 2>&1 & STARTED+=("$!")
wait_until 5 page_up
out="$( source "$INSTALL_SH"; stop_stale_wizard 2>&1; echo "rc=$?" )"
check "one an older installer left (no pid file) is found on the port by its command line, and stopped" has "left on :$SETUP_PORT" "$out"
check "  (returns 0)" has 'rc=0' "$out"
check "  port free" port_free

section "c. something else on the setup page's port"
new_sandbox
node -e 'require("http").createServer().listen(+process.argv[1], "127.0.0.1")' "$SETUP_PORT" & fp=$!; STARTED+=("$fp")
wait_until 5 not port_free
out="$( source "$INSTALL_SH"; stop_stale_wizard && rc=0 || rc=$?; echo "rc=$rc holder=$STALE_HOLDER" )"
check "it is not taken for a setup page: refused, and named" has 'rc=1 holder=.*node' "$out"
bash "$HARNESS" page > "$T/out" 2>&1; rc=$?
check "the installer stops (1)" eq "$rc" 1
check "  with a clear message" file_has "port $SETUP_PORT, the setup page's, is taken by something that isn't one" "$T/out"
check "  and the other program is still running" alive "$fp"
kill "$fp"

section "c. a second installer while one runs"
new_sandbox
bash "$HARNESS" page > "$T/out" 2>&1 & hp=$!; STARTED+=("$hp")
wait_until 10 page_up
out="$( source "$INSTALL_SH"; stop_stale_wizard && rc=0 || rc=$?; echo "rc=$rc holder=$STALE_HOLDER" )"
check "the running install's page is not stale" has 'rc=1 holder=the setup page of an install that is still running' "$out"
bash "$HARNESS" page > "$T/out2" 2>&1; rc=$?
check "a second installer refuses to start" eq "$rc" 1
check "  saying why" file_has "another install is running (pid $hp)" "$T/out2"
check "  and the first one's page is untouched" [ "$(state)" == awaiting-host ]
kill -HUP "$hp"; wait "$hp"

section "d/f. nginx: the admin's site replaces the setup page's; an installed box keeps its host"
new_sandbox
( source "$INSTALL_SH"; setup_vhost_enable )
check "the setup page's site: enabled, ft-admin and default off" bash -c "test -L '$NGINX_DIR/sites-enabled/genie-setup' && ! test -e '$NGINX_DIR/sites-enabled/ft-admin'"
check "  with a 503 saying what to do when the page is gone" grep -q 'error_page 502 504 = @setup_gone' "$NGINX_DIR/sites-available/genie-setup"
echo "server {}" > "$NGINX_DIR/sites-available/ft-admin"; echo "server {}" > "$NGINX_DIR/sites-available/default"
ln -s "$NGINX_DIR/sites-available/default" "$NGINX_DIR/sites-enabled/default"
echo 0123456789abcdef01234567 > "$INSTALL_DIR/setup-code.txt"
( source "$INSTALL_SH"; admin_vhost_enable; retire_setup_files )
check "a run without the page: only ft-admin enabled" eq "$(ls "$NGINX_DIR/sites-enabled")" ft-admin
check "  genie-setup's file gone" not test -e "$NGINX_DIR/sites-available/genie-setup"
check "  the setup code gone" not test -e "$INSTALL_DIR/setup-code.txt"
new_sandbox
printf '[Service]\nEnvironment=PORT=3002\nEnvironment=APP_PUBLIC_HOSTS=box.example.com\n' > "$ADMIN_UNIT_FILE"
echo "server {}" > "$NGINX_DIR/sites-available/ft-admin"; ln -s "$NGINX_DIR/sites-available/ft-admin" "$NGINX_DIR/sites-enabled/ft-admin"
HOLD=0 bash "$HARNESS" page > "$T/out" 2>&1; rc=$?
check "a re-run on an installed box (no PUBLIC_HOST) ends well" eq "$rc" 0
check "  keeps its host, without the setup page" eq "$(cat "$T/after-host")" "box.example.com 0"
check "  the admin's site untouched, no setup site" bash -c 'test -L "$1/sites-enabled/ft-admin" && ! test -e "$1/sites-available/genie-setup"' _ "$NGINX_DIR"
check "  nothing listens on the setup port" port_free

# ----------------------------------------------------------------------------------------------------------------
# The self-check (2026-12-18: admin.service ran a bare `next start`, terminals stuck on "Still connecting…"). Stand-ins
# for the admin on free ports: "server" answers a terminal's handshake as admin/server.mjs does (the Origin first:
# 403 unless it's the Host or one of APP_PUBLIC_HOSTS; then no session: 401), "bare" leaves it unanswered as `next
# start` does, "open" answers 401 whatever the Origin, "gone" 503 as nginx does when the setup page is gone.
cat > "$ROOT/admin-standin.js" <<'EOF'
const http = require("http");
const mode = process.env.MODE;
const hosts = (process.env.APP_PUBLIC_HOSTS || "").split(",").filter(Boolean);
const s = http.createServer((q, r) => { r.writeHead(mode === "gone" ? 503 : 200); r.end(); });
s.on("upgrade", (req, sock) => {
  if (mode === "bare") return;
  if (mode === "gone") return sock.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  if (new URL(req.url, "http://x").pathname !== "/admin/pty") return sock.destroy();
  let host = "";
  try { host = new URL(req.headers.origin).host; } catch {}
  const ok = mode === "open" || host === String(req.headers.host || "") || hosts.includes(host);
  sock.end(ok ? "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n" : "HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
});
s.listen(Number(process.env.PORT), "127.0.0.1");
EOF
listening() { [[ -n "$(ss -ltnH "sport = :$1")" ]]; }
standin() {         # standin <variable> <mode> [APP_PUBLIC_HOSTS]: the variable gets its URL
  local port; port="$(free_port)"
  MODE="$2" APP_PUBLIC_HOSTS="${3:-}" PORT="$port" node "$ROOT/admin-standin.js" >/dev/null 2>&1 & STARTED+=("$!"); disown "$!"
  wait_until 5 listening "$port"
  printf -v "$1" 'http://127.0.0.1:%s' "$port"
}
standin A_SERVER server box.example.com; standin A_WRONG server other.example.com
standin A_OPEN open; standin A_BARE bare; standin A_GONE gone
EXEC_NEXT='{ path=/usr/bin/node ; argv[]=/usr/bin/node /opt/project/admin/node_modules/next/dist/bin/next start -p 3002 -H 127.0.0.1 ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }'
EXEC_CTL='{ path=/usr/local/bin/admin-ctl ; argv[]=/usr/local/bin/admin-ctl serve ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }'
EXEC_NODE='{ path=/usr/bin/node ; argv[]=/usr/bin/node /opt/project/admin/server.mjs ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }'
sc() {              # sc admin|site <ExecStart> <admin URL> [site URL]: "rc=N sentence", warnings on fd 3
  ( source "$INSTALL_SH"
    systemctl() { [[ "$1" == show ]] && printf '%s\n' "$EXEC"; return 0; }
    nginx() { [[ -z "${NGINX_T:-}" ]] || printf '%s\n' "$NGINX_T" >&2; return "${NGINX_RC:-0}"; }
    EXEC="$2" PUBLIC_HOST=box.example.com SELFCHECK_ADMIN_URL="$3" SELFCHECK_SITE_URL="${4:-$3}"
    if "selfcheck_$1" >&3 2>&3; then echo "rc=0"; else echo "rc=$? $SELFCHECK_FAIL"; fi )
}

section "g. self-check: admin.service and the admin's answers"
new_sandbox
out="$(sc admin "$EXEC_NEXT" "$A_SERVER" 3>/dev/null)"
check "a bare next start in the unit: refused, saying what it runs" \
  hasF "rc=1 admin.service doesn't start admin/server.mjs (it runs: /usr/bin/node /opt/project/admin/node_modules/next/dist/bin/next start -p 3002 -H 127.0.0.1), so the terminals, boards and browser bridge can't connect." "$out"
check "admin-ctl serve, the admin answering as server.mjs: passes" eq "$(sc admin "$EXEC_CTL" "$A_SERVER" 3>/dev/null)" rc=0
check "node server.mjs: passes" eq "$(sc admin "$EXEC_NODE" "$A_SERVER" 3>/dev/null)" rc=0
t0=$SECONDS; out="$(sc admin "$EXEC_CTL" "$A_BARE" 3>/dev/null)"; took=$((SECONDS - t0))
check "a handshake nobody answers (next start's way): refused" hasF "rc=1 The terminals' socket (/admin/pty on the admin's port) answered nothing within 5 s instead of 401" "$out"
check "  after two tries of 5 s ($took s)" [ "$took" -ge 9 -a "$took" -le 13 ]
check "the admin refusing its own host (APP_PUBLIC_HOSTS wrong): named" \
  hasF "rc=1 The admin refuses its own host as the terminals' origin: admin.service's APP_PUBLIC_HOSTS isn't box.example.com." "$(sc admin "$EXEC_CTL" "$A_WRONG" 3>/dev/null)"
check "an admin taking another site's origin: refused" \
  hasF "rc=1 The terminals' socket answered 401 instead of 403 to a handshake from another site's origin." "$(sc admin "$EXEC_CTL" "$A_OPEN" 3>/dev/null)"

section "g. self-check: nginx"
ln -s "$NGINX_DIR/sites-available/ft-admin" "$NGINX_DIR/sites-enabled/ft-admin"
check "the admin's site alone, the socket through it: passes" eq "$(sc site "$EXEC_CTL" "$A_SERVER" 3>/dev/null)" rc=0
echo "server {}" > "$NGINX_DIR/sites-available/other"; ln -s "$NGINX_DIR/sites-available/other" "$NGINX_DIR/sites-enabled/other"
out="$(sc site "$EXEC_CTL" "$A_SERVER" 3>&1)"
check "another site of the owner's on too: passes, named in a warning" bash -c '[[ "$1" == *"kept: other"* && "$1" == *rc=0 ]]' _ "$out"
rm "$NGINX_DIR/sites-enabled/other"
ln -s "$NGINX_DIR/sites-available/genie-setup" "$NGINX_DIR/sites-enabled/genie-setup"
check "the setup page's site still on (even a dangling link): refused" \
  hasF "rc=1 nginx still has its genie-setup site on beside the admin's." "$(sc site "$EXEC_CTL" "$A_SERVER" 3>/dev/null)"
rm "$NGINX_DIR/sites-enabled/genie-setup"
out="$(NGINX_T='nginx: [warn] conflicting server name "_" on 0.0.0.0:3000, ignored' sc site "$EXEC_CTL" "$A_SERVER" 3>/dev/null)"
check "nginx -t warning of a conflicting server name on :3000: refused" \
  hasF 'rc=1 nginx reports a conflicting server name "_" on :3000: another site answers for the admin'"'"'s.' "$out"
check "nginx -t failing: refused" hasF "rc=1 nginx's configuration doesn't pass nginx -t." "$(NGINX_RC=1 sc site "$EXEC_CTL" "$A_SERVER" 3>/dev/null)"
out="$(sc site "$EXEC_CTL" "$A_SERVER" "$A_GONE" 3>/dev/null)"
check "the socket not reaching the admin through nginx (15 s of tries): refused, nginx blamed" \
  hasF "rc=1 Through nginx (:3000, host box.example.com) the terminals' socket answered 503 instead of 401, while the admin itself answers: nginx's site is at fault." "$out"

section "g. the self-check and the hand-over, with the setup page"
new_sandbox; confirmed_setup_dir
export FAKE_EXECSTART="$EXEC_CTL" SELFCHECK_ADMIN_URL="$A_SERVER" SELFCHECK_SITE_URL="$A_SERVER"
bash "$HARNESS" handover > "$T/out" 2>&1; rc=$?
check "all well: the run ends well" eq "$rc" 0
check "  the checks are in the log" bash -c 'grep -q "the terminals.* socket answers: 401 without a session, 403 from another site" "$1" && grep -q "nginx: the admin.s site alone" "$1"' _ "$T/out"
check "  the admin's site on, the page's gone" bash -c 'test -L "$1/sites-enabled/ft-admin" && ! test -e "$1/sites-enabled/genie-setup" && ! test -e "$1/sites-available/genie-setup"' _ "$NGINX_DIR"
check "  the page stopped, its folder gone" bash -c '! test -e "$1"' _ "$SETUP_DIR"
check "  nothing left on the setup port" port_free

new_sandbox; confirmed_setup_dir
export FAKE_EXECSTART="$EXEC_NEXT" SELFCHECK_ADMIN_URL="$A_SERVER" SELFCHECK_SITE_URL="$A_SERVER" SETUP_LINGER_SEC=3600
bash "$HARNESS" handover > "$T/out" 2>&1; rc=$?
check "the unit runs next start: the run fails (exit 1)" eq "$rc" 1
check "  the page stays, at the self-check stage" eq "$(status | jq_ current)" selfcheck
check "  its state failed" eq "$(state)" failed
check "  the sentence on the page" hasF "admin.service doesn't start admin/server.mjs (it runs: /usr/bin/node /opt/project/admin/node_modules/next/dist/bin/next start" "$(status | jq_ installer.detail)"
check "  and in the log" file_has "ERROR:.*admin.service doesn't start admin/server.mjs" "$T/out"
check "  the setup page's site still on, the admin's not" bash -c 'test -L "$1/sites-enabled/genie-setup" && ! test -e "$1/sites-enabled/ft-admin"' _ "$NGINX_DIR"
check "  the stage is the one between start and the hand-over" eq "$(status | jq_ stages | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).map(x=>x.key+":"+x.state).slice(-3).join(" ")))')" "start:done selfcheck:failed ready:pending"
( source "$INSTALL_SH"; stop_wizard )

new_sandbox; confirmed_setup_dir
export FAKE_EXECSTART="$EXEC_CTL" SELFCHECK_ADMIN_URL="$A_SERVER" SELFCHECK_SITE_URL="$A_SERVER" FAKE_NGINX_BAD_ADMIN=1
bash "$HARNESS" handover > "$T/out" 2>&1; rc=$?
check "nginx -t failing with the admin's site: the run fails" eq "$rc" 1
check "  no hand-over: the page's site back on, the admin's off" bash -c 'test -L "$1/sites-enabled/genie-setup" && ! test -e "$1/sites-enabled/ft-admin"' _ "$NGINX_DIR"
check "  the page says so" hasF "nginx's configuration with the admin's site doesn't pass nginx -t" "$(status | jq_ installer.detail)"
check "  nginx's words in the log" file_has 'nginx: \[emerg\] in ft-admin' "$T/out"
( source "$INSTALL_SH"; stop_wizard )
unset FAKE_NGINX_BAD_ADMIN

new_sandbox; confirmed_setup_dir
export FAKE_EXECSTART="$EXEC_CTL" SELFCHECK_ADMIN_URL="$A_SERVER" SELFCHECK_SITE_URL="$A_GONE"
bash "$HARNESS" handover > "$T/out" 2>&1; rc=$?
check "nginx's half failing after the hand-over: the run fails" eq "$rc" 1
check "  the sentence in the log" file_has "ERROR:.*Through nginx (:3000, host box.example.com) the terminals' socket answered 503" "$T/out"
check "  the admin's site stays on" test -L "$NGINX_DIR/sites-enabled/ft-admin"
check "  the page and its folder gone (a re-run won't bring the page back over the admin)" bash -c '! test -e "$1"' _ "$SETUP_DIR"
check "  nothing left on the setup port" port_free
unset FAKE_EXECSTART SELFCHECK_ADMIN_URL SELFCHECK_SITE_URL

# ----------------------------------------------------------------------------------------------------------------
# b. The detached run, around a stand-in installer that starts as install.sh's detached run does.
fake_installer() {  # fake_installer <file> <exit code> <steps>
  cat > "$1" <<EOF
#!/usr/bin/env bash
source "$INSTALL_SH" "\$@"      # --detached <settings>: loads them, removes the file, output to the log
claim_run
install_traps
log "fake install: token=\${GENIE_VPS_TOKEN:-unset} pw=\${ADMIN_PASSWORD:-unset} host=\${PUBLIC_HOST:-unset} cwd=\$PWD"
for i in \$(seq 1 $3); do log "step \$i"; sleep 0.4; done
exit $2
EOF
}
launch() { ( source "$INSTALL_SH"; SELF="$FAKE"; run_detached ); }   # what `sudo bash install.sh` does from a session
SECRET_PW='Pa ss$w0rd"x'

detach_tests() {    # detach_tests <systemd|setsid>
  local via="$1" lp lp2 rc out unit
  new_sandbox
  export INSTALL_DETACH_VIA="$via" GENIE_VPS_TOKEN="tok-$$-secret" ADMIN_PASSWORD="$SECRET_PW" PUBLIC_HOST=box.example.com
  if [[ "$via" == systemd ]]; then export INSTALL_SYSTEMD_USER=1 INSTALL_UNIT="gi-test-$$-$RANDOM"; UNITS+=("$INSTALL_UNIT"); fi
  FAKE="$T/fake-install.sh"; fake_installer "$FAKE" 7 5

  section "b ($via). detached: the caller follows the log and returns the install's exit code"
  launch > "$T/l1" 2>&1 & lp=$!; STARTED+=("$lp")
  wait_until 10 file_has 'step 1' "$INSTALL_LOG"
  check "the settings file is gone once the run started" not test -e "$INSTALL_STATE_DIR/env"
  if [[ "$via" == systemd ]]; then
    out="$(systemctl --user show "$INSTALL_UNIT.service" -p Environment -p ExecStart 2>&1)"
    check "the unit's properties hold no secret (what systemctl show gives anyone)" bash -c "grep -q 'ExecStart=.*--detached' <<< \"\$1\" && ! grep -qE 'tok-|Pa ss' <<< \"\$1\"" _ "$out"
  fi
  wait "$lp"; rc=$?
  check "the caller returns the install's code (7)" [ "$rc" -eq 7 ]
  check "  having printed its lines" file_has 'step 5' "$T/l1"
  check "  the settings as given (quotes, \$, spaces), from the caller's folder" \
    hasF "fake install: token=tok-$$-secret pw=$SECRET_PW host=box.example.com cwd=$PWD" "$(cat "$T/l1")"

  section "b ($via). the caller's pipe closes: the install goes on"
  launch | head -n 1 > /dev/null
  pid="$(cut -d' ' -f1 "$INSTALL_STATE_DIR/installer.pid")"
  check "the caller is gone, the install still runs" alive "$pid"
  check "  and ends on its own with its code recorded" wait_until 10 exit_file_is "$pid" 7
  check "  its last step in the log" grep -q 'step 5' <<< "$(tail -n 3 "$INSTALL_LOG")"

  section "b ($via). the caller is hung up on (a closed SSH session): the install goes on"
  # A terminal's hang-up goes to its foreground process group: the caller and its tail.
  set -m; launch > "$T/l2" 2>&1 & lp=$!; set +m; STARTED+=("$lp")
  wait_until 10 bash -c '[ "$(grep -c "step 1" "$1")" -ge 3 ]' _ "$INSTALL_LOG"
  pid="$(cut -d' ' -f1 "$INSTALL_STATE_DIR/installer.pid")"
  kill -HUP -- "-$lp"; wait "$lp" 2>/dev/null; rc=$?
  check "the caller ends (129)" [ "$rc" -eq 129 ]
  check "  while the install still runs" alive "$pid"
  check "the install ends on its own, code recorded" wait_until 10 exit_file_is "$pid" 7

  section "b ($via). a second caller follows the running install from its start"
  launch > "$T/l3" 2>&1 & lp=$!; STARTED+=("$lp")
  wait_until 10 bash -c '[ "$(grep -c "step 2" "$1")" -ge 4 ]' _ "$INSTALL_LOG"
  launch > "$T/l4" 2>&1; rc=$?
  check "it doesn't start another" file_has 'already running' "$T/l4"
  check "  and returns the same code (7)" eq "$rc" 7
  check "  having printed the run from its first line to its last" bash -c 'grep -q "fake install" "$1" && grep -q "step 5" "$1"' _ "$T/l4"
  wait "$lp"

  section "b ($via). Ctrl-C in the caller stops the install"
  fake_installer "$FAKE" 0 50
  set -m; launch > "$T/l5" 2>&1 & lp=$!; set +m; STARTED+=("$lp")
  wait_until 10 bash -c '[ "$(grep -c "step 1" "$1")" -ge 5 ]' _ "$INSTALL_LOG"
  kill -INT -- "-$lp"; wait "$lp"; rc=$?
  check "the install ends on SIGTERM (143), and the caller returns that" [ "$rc" -eq 143 ]
  check "  the install says how it ended" file_has "install failed (exit 143 (SIGTERM) during: step" "$INSTALL_LOG"
  unset GENIE_VPS_TOKEN ADMIN_PASSWORD
}
if systemctl --user is-system-running >/dev/null 2>&1 || [[ "$(systemctl --user is-system-running 2>/dev/null)" == degraded ]]; then
  detach_tests systemd
else
  section "b (systemd). skipped: no user systemd here"
fi
detach_tests setsid

section "b. when it detaches"
new_sandbox
out="$( source "$INSTALL_SH"; INSTALL_FOREGROUND=1; should_detach && echo yes || echo no )"
check "INSTALL_FOREGROUND=1: never" [ "$out" == no ]
out="$( source "$INSTALL_SH"; should_detach && echo yes || echo no )"
check "not root: never (it would need the system's systemd)" [ "$out" == no ]

section "h. nginx: the proxies it believes X-Forwarded-For from (TRUSTED_PROXIES)"
new_sandbox
SITE="$NGINX_DIR/sites-available/ft-admin"
tp() { ( source "$INSTALL_SH"; trusted_proxies ); }
check "no setting, a site without the lines: the cloud's ingress" eq "$(tp)" 10.107.3.66
printf '    set_real_ip_from  10.0.0.0/8;\n    real_ip_header    X-Forwarded-For;\n' > "$SITE"
check "the site's old 10.0.0.0/8: not kept" eq "$(tp)" 10.107.3.66
printf '    set_real_ip_from  10.107.3.66;\n    set_real_ip_from 10.107.3.0/28 ;\n' > "$SITE"
check "a re-run keeps the site's own list" eq "$(tp)" "10.107.3.66 10.107.3.0/28"
check "given: it wins, commas or spaces" eq "$(TRUSTED_PROXIES='10.1.2.3, 2001:db8::/32' tp)" "10.1.2.3 2001:db8::/32"
check "none: no real_ip lines, and a re-run keeps it" bash -c '
  lines="$(source "$1"; real_ip_lines none)"; ! grep -q real_ip <<< "$lines" || exit 1
  printf "%s\n" "$lines" > "$2"; [[ "$(source "$1"; trusted_proxies)" == none ]]' _ "$INSTALL_SH" "$SITE"
for bad in '10.1.2.3; include /etc/passwd' 300.1.1.1 10.0.0.0/33 '*' proxy.example none,10.1.2.3; do
  out="$(TRUSTED_PROXIES="$bad" tp)"; rc=$?
  check "refused, and named: $bad" bash -c '(( $1 != 0 )) && [[ -n "$2" && "$3" == *"$2"* ]]' _ "$rc" "$out" "$bad"
done
check "the site's lines: one set_real_ip_from each, then the header" eq "$(source "$INSTALL_SH"; real_ip_lines "10.1.2.3 10.1.2.4")" \
  "$(printf '    set_real_ip_from  10.1.2.3;\n    set_real_ip_from  10.1.2.4;\n    real_ip_header    X-Forwarded-For;\n    real_ip_recursive on;')"

section "i. no secret on sudo's command line (it logs every one): the database password goes on stdin"
new_sandbox
mkdir -p "$T/bin"
printf '#!/usr/bin/env bash\nprintf "npm %%s with DATABASE_URL=%%s\\n" "$*" "$DATABASE_URL" >> "%s"\n' "$T/got" > "$T/bin/npm"
chmod +x "$T/bin/npm"
(
  source "$INSTALL_SH"
  # sudo as a stand-in: its argv to a file, its stdin to another; the genie shell's command is run, as this user
  sudo() {
    printf '%s\n' "$*" >> "$T/argv"
    if [[ "$1 $2" == "-u postgres" ]]; then cat >> "$T/got"; else PATH="$T/bin:$PATH" bash -c "${*: -1}"; fi
  }
  DB_USER=admin_app DB_PASSWORD="FAKEPW123'\\x"
  set_db_role alter; set_db_role create
  migrate_db "postgresql://admin_app:FAKEPW123@localhost:5432/admin_dashboard" > /dev/null
)
check "sudo's argv: no password (psql, then genie's shell)" bash -c '[[ -s "$1" ]] && ! grep -q FAKEPW "$1"' _ "$T/argv"
check "psql got it on stdin, quoted for SQL" file_has "^ALTER ROLE admin_app WITH LOGIN PASSWORD E'FAKEPW123''\\\\\\\\x';$" "$T/got"
check "  and the CREATE the same way" file_has "^CREATE ROLE admin_app LOGIN PASSWORD E'FAKEPW123''" "$T/got"
check "the migration got DATABASE_URL in genie's shell" file_has "^npm run db:migrate with DATABASE_URL=postgresql://admin_app:FAKEPW123@localhost:5432/admin_dashboard$" "$T/got"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
(( FAIL == 0 ))

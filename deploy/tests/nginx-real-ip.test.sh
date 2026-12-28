#!/usr/bin/env bash
#
# nginx-real-ip.test.sh — deploy/nginx-real-ip.sh against copies of a real admin site, in a sandbox: no root,
# nothing outside a temp folder.
#
#   bash deploy/tests/nginx-real-ip.test.sh
#
# The site is fixtures/ft-admin, a copy of an installed box's own (installed in August, fixed by hand on
# 2026-12-25: set_real_ip_from the ingress, X-Forwarded-Host after Host). "The old site" is that copy as the box had
# it before the fix (10.0.0.0/8, no X-Forwarded-Host), made from it here. The site is in a temp folder (NGINX_DIR);
# nginx, systemctl, ss, ip and sleep are stubs that record what they're asked: ss answers with the connections a
# test gives it (one file for every look, or one per look), ip with this machine's addresses (10.128.5.198 and
# loopback), sleep at once.
#
# Not reached here: root, a real nginx's -t and reload, a real ss.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$(cd "$HERE/.." && pwd)/nginx-real-ip.sh"
INSTALL_SH="$(cd "$HERE/.." && pwd)/install.sh"
FIXTURE="$HERE/fixtures/ft-admin"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/nginx-real-ip-test.XXXXXX")"
trap 'rm -rf "$ROOT"' EXIT
PASS=0 FAIL=0

pass() { PASS=$((PASS + 1)); printf '  ok    %s\n' "$*"; }
fail() { FAIL=$((FAIL + 1)); printf '  FAIL  %s\n' "$*"; }
check() { local what="$1"; shift; if "$@"; then pass "$what"; else fail "$what"; fi; }
section() { printf '\n%s\n' "$*"; }
not() { ! "$@"; }
eq() { [[ "$1" == "$2" ]]; }
hasF() { grep -qF -- "$1" <<< "$2"; }          # hasF <string> <text>

# The stubs, on PATH before the system's: each records its arguments in $T/calls.
mkdir -p "$ROOT/bin"
stub() { printf '#!/usr/bin/env bash\necho "%s $*" >> "$T/calls"\n%s\n' "$1" "$2" > "$ROOT/bin/$1"; chmod +x "$ROOT/bin/$1"; }
stub ss 'n=$(( $(cat "$T/ss.n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$T/ss.n"
if [[ -f "$T/ss.$n" ]]; then cat "$T/ss.$n"; else cat "$T/ss" 2>/dev/null; fi; exit 0'
stub ip 'printf "1: lo    inet 127.0.0.1/8 scope host lo\n1: lo    inet6 ::1/128 scope host\n2: ens3    inet 10.128.5.198/24 brd 10.128.5.255 scope global ens3\n2: ens3    inet6 fe80::f816:3eff:fe0c:a493/64 scope link\n"'
stub nginx 'if [[ -n "${FAKE_NGINX_REFUSE:-}" ]] && grep -q -- "$FAKE_NGINX_REFUSE" "$NGINX_DIR/sites-available/ft-admin"; then
  echo "nginx: [emerg] unknown directive in $NGINX_DIR/sites-available/ft-admin:20" >&2; exit 1; fi
echo "nginx: the configuration file syntax is ok" >&2'
stub systemctl 'exit "${FAKE_RELOAD_RC:-0}"'
stub sleep ':'      # the looks' waits: recorded, not waited

# The sites
old_site() {        # the box's site before its hand fix
  sed -e 's#^    set_real_ip_from  10\.107\.3\.66;$#    set_real_ip_from  10.0.0.0/8;#' \
      -e '/^    proxy_set_header X-Forwarded-Host  \$host;$/d' "$FIXTURE"
}
wide_with_xfh() { sed 's#^    set_real_ip_from  10\.107\.3\.66;$#    set_real_ip_from  10.0.0.0/8;#' "$FIXTURE"; }
none_site() {       # what install.sh writes for TRUSTED_PROXIES=none, in place of the real_ip lines
  local none; none="$(source "$INSTALL_SH"; real_ip_lines none)"
  awk -v none="$none" '/^    set_real_ip_from / { print none; next } /^    real_ip_(header|recursive) / { next } { print }' "$FIXTURE"
}

new_sandbox() {     # new_sandbox < <(the site): a fresh folder with it as the admin's site (not in a pipe: a subshell)
  T="$(mktemp -d "$ROOT/s.XXXX")"
  export T NGINX_DIR="$T/nginx"
  unset TRUSTED_PROXIES FAKE_NGINX_REFUSE FAKE_RELOAD_RC WATCH_LOOKS WATCH_EVERY SITE_PORT
  mkdir -p "$NGINX_DIR/sites-available"
  SITE="$NGINX_DIR/sites-available/ft-admin"
  cat > "$SITE"
  cp -p "$SITE" "$T/before"
  : > "$T/calls"
}
conns() { local p; for p in "$@"; do printf '0      0      10.128.5.198:3000 %s\n' "$p"; done; }   # ss's lines
run() { OUT="$(PATH="$ROOT/bin:$PATH" bash "$SCRIPT" 2>&1)"; RC=$?; mv "$T/calls" "$T/calls.last"; : > "$T/calls"; rm -f "$T/ss.n"; }
called() { grep -c -- "^$1" "$T/calls.last"; }
unchanged() { cmp -s "$SITE" "$T/before"; }
backups() { find "$NGINX_DIR/sites-available" -name 'ft-admin.bak-*' | wc -l; }
untouched() {       # the site as it was, no backup, nginx neither tested nor reloaded
  unchanged && [[ "$(backups)" == 0 && "$(called 'nginx ')" == 0 && "$(called 'systemctl ')" == 0 ]]
}
realip() { grep -E '^[[:space:]]*(set_real_ip_from|real_ip_header|real_ip_recursive|# TRUSTED_PROXIES)' "$SITE"; }
xfh_lines() { grep -c 'X-Forwarded-Host' "$SITE"; }
line_after_host() { awk '/^    proxy_set_header Host / { getline; print; exit }' "$SITE"; }

# ----------------------------------------------------------------------------------------------------------------
section "the fixtures"
old_site > "$ROOT/old"
check "the old site differs from the fixed one by the two lines of the fix" \
  eq "$(diff "$ROOT/old" "$FIXTURE" | grep -c '^[<>]')" 3
check "  10.0.0.0/8 in it, no X-Forwarded-Host" bash -c 'grep -q "set_real_ip_from  10.0.0.0/8;" "$1" && ! grep -q X-Forwarded-Host "$1"' _ "$ROOT/old"

section "10.0.0.0/8 and one peer: narrowed to it, and X-Forwarded-Host added"
new_sandbox < <(old_site)
conns 10.107.3.66:50044 10.107.3.66:42212 127.0.0.1:5555 10.128.5.198:41000 '[::1]:4444' '[fe80::f816:3eff:fe0c:a493%ens3]:6000' > "$T/ss"
run
check "ends with 0" eq "$RC" 0
check "the site is the fixed one, byte for byte" cmp -s "$SITE" "$FIXTURE"
check "  the site as it was is kept beside it" bash -c 'f=("$1".bak-*); [[ ${#f[@]} == 1 ]] && cmp -s "${f[0]}" "$2"' _ "$SITE" "$T/before"
check "  its owner and mode kept" eq "$(stat -c '%u %a' "$SITE")" "$(stat -c '%u %a' "$T/before")"
check "it looked 6 times at the connections to :3000, 4 s apart (20 s)" \
  bash -c '[[ $1 == 6 && $2 == 5 && $3 == 5 ]]' _ "$(called 'ss -Htn state established ( sport = :3000 )')" "$(called 'sleep 4$')" "$(called 'sleep ')"
check "nginx -t, then a reload" eq "$(grep -E '^(nginx|systemctl) ' "$T/calls.last" | tr '\n' ,)" "nginx -t,systemctl reload nginx,"
check "it says whom it saw and believes now (loopback and this machine left out)" \
  hasF "came from 10.107.3.66 (6 of 6 looks): X-Forwarded-For believed from 10.107.3.66 only" "$OUT"
check "  and what it changed" bash -c 'grep -qF -- "-     set_real_ip_from  10.0.0.0/8;" <<< "$1" && grep -qF -- "+     set_real_ip_from  10.107.3.66;" <<< "$1" && grep -qF -- "+     proxy_set_header X-Forwarded-Host  \$host;" <<< "$1"' _ "$OUT"
run
check "a second run: nothing to change, nothing watched, no reload" bash -c '[[ $1 == 0 ]] && grep -q "nothing to change" <<< "$2"' _ "$RC" "$OUT"
check "  no second backup, nginx neither tested nor reloaded, no ss" \
  bash -c '[[ $1 == 1 && $2 == 0 && $3 == 0 && $4 == 0 ]]' _ "$(backups)" "$(called 'nginx ')" "$(called 'systemctl ')" "$(called 'ss ')"

section "the looks add up: a peer seen in one look only"
new_sandbox < <(old_site)
conns 10.107.3.66:50044 > "$T/ss.4"
run
check "narrowed to it" bash -c '[[ $1 == 0 ]] && grep -qx "    set_real_ip_from  10.107.3.66;" "$2"' _ "$RC" "$SITE"
check "  and says it was in 1 of 6 looks" hasF "10.107.3.66 (1 of 6 looks)" "$OUT"

section "the peer as ss prints it: ::ffff:-mapped, behind a v6 listener"
new_sandbox < <(old_site)
printf '0      0      [::ffff:10.128.5.198]:3000 [::ffff:10.107.3.66]:50044\n' > "$T/ss"
run
check "read as 10.107.3.66" bash -c '[[ $1 == 0 ]] && grep -qx "    set_real_ip_from  10.107.3.66;" "$2"' _ "$RC" "$SITE"

section "no peer: 10.0.0.0/8 left, with a warning"
new_sandbox < <(wide_with_xfh)
run
check "ends with 0" eq "$RC" 0
check "  the site as it was, no backup, no nginx -t, no reload" untouched
check "a WARNING: nobody seen" hasF "WARNING: no connection to :3000 from another machine in 20 s." "$OUT"
check "  and the command to set it" hasF "sudo TRUSTED_PROXIES=<its address> $SCRIPT" "$OUT"
new_sandbox < <(wide_with_xfh)
conns 127.0.0.1:5555 10.128.5.198:41000 '[::1]:4444' > "$T/ss"
run
check "only loopback and this machine's own: the same, and it names them" \
  bash -c '[[ $1 == 0 ]] && grep -qF "only this machine'"'"'s own: 10.128.5.198 (6 of 6 looks), 127.0.0.1 (6 of 6 looks), ::1 (6 of 6 looks)" <<< "$2"' _ "$RC" "$OUT"
check "  the site untouched" untouched
new_sandbox < <(old_site)
run
check "the old site, no peer: 10.0.0.0/8 left, X-Forwarded-Host added all the same" \
  bash -c '[[ $1 == 0 ]] && grep -q "set_real_ip_from  10.0.0.0/8;" "$2" && [[ $(grep -c X-Forwarded-Host "$2") == 1 ]]' _ "$RC" "$SITE"
check "  with the warning, and a reload" bash -c 'grep -q "WARNING: no connection" <<< "$1" && [[ $2 == 1 ]]' _ "$OUT" "$(called 'systemctl reload nginx')"

section "two peers: 10.0.0.0/8 left, with a warning"
new_sandbox < <(wide_with_xfh)
conns 10.107.3.66:50044 10.107.3.70:41000 10.107.3.66:42212 > "$T/ss"
run
check "ends with 0" eq "$RC" 0
check "  no backup, no nginx -t, no reload" untouched
check "a WARNING naming both" hasF "WARNING: connections to :3000 came from more than one address in 20 s: 10.107.3.66 (6 of 6 looks), 10.107.3.70 (6 of 6 looks)" "$OUT"
check "  and the command to set it" hasF "sudo TRUSTED_PROXIES=<its address> $SCRIPT" "$OUT"
new_sandbox < <(wide_with_xfh)
conns 10.107.3.66:50044 > "$T/ss.1"; conns 10.107.3.70:41000 > "$T/ss.5"
run
check "one in an early look, the other in a late one: the same" \
  bash -c '[[ $1 == 0 ]] && grep -qF "10.107.3.66 (1 of 6 looks), 10.107.3.70 (1 of 6 looks)" <<< "$2"' _ "$RC" "$OUT"
check "  the site untouched" untouched

section "one peer outside 10.0.0.0/8: left, with a warning (believing it would widen the trust)"
for p in 172.17.0.5:41000=172.17.0.5 203.0.113.7:443=203.0.113.7 '[2001:db8::5]:443=2001:db8::5'; do
  new_sandbox < <(wide_with_xfh)
  conns "${p%=*}" > "$T/ss"
  run
  check "${p#*=}: ends with 0, with the warning" bash -c '[[ $1 == 0 ]] && grep -qF "WARNING: every connection to :3000 came from $3 (6 of 6 looks), outside 10.0.0.0/8" <<< "$2"' _ "$RC" "$OUT" "${p#*=}"
  check "  no backup, no nginx -t, no reload" untouched
done

section "already narrowed, or none: left as it is"
new_sandbox < "$FIXTURE"
conns 10.107.3.70:41000 > "$T/ss"
run
check "narrowed (the box's own site): ends with 0, says so" \
  bash -c '[[ $1 == 0 ]] && grep -qF "believes X-Forwarded-For from 10.107.3.66 only (the site'"'"'s own list): left as it is" <<< "$2"' _ "$RC" "$OUT"
check "  X-Forwarded-Host already set" hasF 'X-Forwarded-Host: set from $host already' "$OUT"
check "  nothing watched" eq "$(called 'ss ')" 0
check "  no backup, no nginx -t, no reload" untouched
new_sandbox < <(none_site)
run
check "the none marker: ends with 0, says so" bash -c '[[ $1 == 0 ]] && grep -qF "the site says TRUSTED_PROXIES=none" <<< "$2"' _ "$RC" "$OUT"
check "  nothing watched" eq "$(called 'ss ')" 0
check "  no backup, no nginx -t, no reload" untouched
new_sandbox < <(sed 's#^    set_real_ip_from  10\.107\.3\.66;$#    set_real_ip_from  10.107.3.66;\n    set_real_ip_from  10.107.4.0/28;#' "$FIXTURE")
run
check "a list of its own, two entries: left as it is" bash -c '[[ $1 == 0 ]] && grep -qF "from 10.107.3.66 10.107.4.0/28 only" <<< "$2"' _ "$RC" "$OUT"
check "  untouched" untouched
new_sandbox < <(sed 's#^    set_real_ip_from  10\.107\.3\.66;$#    set_real_ip_from  10.0.0.0/8;\n    set_real_ip_from  192.168.1.1;#' "$FIXTURE")
run
check "10.0.0.0/8 beside another: its owner's list, left, with a warning" \
  bash -c '[[ $1 == 0 ]] && grep -qF "WARNING: that list has 10.0.0.0/8 in it" <<< "$2"' _ "$RC" "$OUT"
check "  untouched" untouched
new_sandbox < <(grep -vE '^    (set_real_ip_from|real_ip_header|real_ip_recursive) ' "$FIXTURE")
run
check "no set_real_ip_from at all: left as it is" bash -c '[[ $1 == 0 ]] && grep -qF "no set_real_ip_from in the site" <<< "$2"' _ "$RC" "$OUT"
check "  untouched" untouched

section "TRUSTED_PROXIES given over the site's own list: it wins (a wrong narrowing put right); none and no lines kept"
new_sandbox < "$FIXTURE"
conns 10.107.3.66:50044 > "$T/ss"
TRUSTED_PROXIES=10.107.3.70 run
check "a different list: written in place of the site's, and it says so" \
  bash -c '[[ $1 == 0 ]] && grep -qF "TRUSTED_PROXIES=10.107.3.70, given: written in place of the site'"'"'s own list (10.107.3.66)" <<< "$2"' _ "$RC" "$OUT"
check "  the site's real_ip lines are install.sh's for it, the rest as it was" \
  bash -c '[[ "$1" == "$2" ]] && cmp -s "$3" <(sed "s#^    set_real_ip_from  10\\.107\\.3\\.66;\$#    set_real_ip_from  10.107.3.70;#" "$4")' \
  _ "$(realip)" "$(source "$INSTALL_SH"; real_ip_lines 10.107.3.70)" "$SITE" "$FIXTURE"
check "  the site as it was kept beside it, nginx tested and reloaded, nothing watched" \
  bash -c '[[ $1 == 1 && $2 == 1 && $3 == 1 && $4 == 0 ]] && cmp -s "$5".bak-* "$6"' _ "$(backups)" "$(called 'nginx -t')" "$(called 'systemctl reload nginx')" "$(called 'ss ')" "$SITE" "$FIXTURE"
cp -p "$SITE" "$T/before"
TRUSTED_PROXIES=10.107.3.70 run
check "  the same value again: nothing to change" bash -c '[[ $1 == 0 ]] && grep -q "nothing to change" <<< "$2"' _ "$RC" "$OUT"
check "  no second backup, nginx neither tested nor reloaded" \
  bash -c '[[ $1 == 1 && $2 == 0 && $3 == 0 ]]' _ "$(backups)" "$(called 'nginx ')" "$(called 'systemctl ')"
check "  the site as the first run left it" unchanged
new_sandbox < "$FIXTURE"
TRUSTED_PROXIES='10.107.3.66' run
check "the site's own list, given as it is: nothing to change" \
  bash -c '[[ $1 == 0 ]] && grep -qF "(the site'"'"'s own list): left as it is" <<< "$2" && grep -q "nothing to change" <<< "$2"' _ "$RC" "$OUT"
check "  untouched" untouched
new_sandbox < <(sed 's#^    set_real_ip_from  10\.107\.3\.66;$#    set_real_ip_from  10.0.0.0/8;\n    set_real_ip_from  192.168.1.1;#' "$FIXTURE")
TRUSTED_PROXIES=10.107.3.66 run
check "10.0.0.0/8 beside another, given a value: replaced by it" \
  bash -c '[[ $1 == 0 ]] && [[ "$2" == "$3" ]] && ! grep -q "WARNING: that list" <<< "$4"' _ "$RC" "$(realip)" "$(source "$INSTALL_SH"; real_ip_lines 10.107.3.66)" "$OUT"
new_sandbox < <(none_site)
TRUSTED_PROXIES=10.107.3.66 run
check "the none marker, given a value: not applied, and it says so" \
  bash -c '[[ $1 == 0 ]] && grep -qF "TRUSTED_PROXIES=10.107.3.66 not applied: the site says none" <<< "$2"' _ "$RC" "$OUT"
check "  untouched" untouched
new_sandbox < <(grep -vE '^    (set_real_ip_from|real_ip_header|real_ip_recursive) ' "$FIXTURE")
TRUSTED_PROXIES=10.107.3.66 run
check "no set_real_ip_from, given a value: not applied, and it says so" \
  bash -c '[[ $1 == 0 ]] && grep -qF "TRUSTED_PROXIES=10.107.3.66 not applied: the site has no set_real_ip_from" <<< "$2"' _ "$RC" "$OUT"
check "  untouched" untouched

section "TRUSTED_PROXIES given: used in place of 10.0.0.0/8; refused when it isn't an address"
new_sandbox < <(old_site)
conns 10.107.3.70:41000 > "$T/ss"
TRUSTED_PROXIES='10.107.3.66, 10.107.3.0/28' run
check "ends with 0, nothing watched" bash -c '[[ $1 == 0 && $2 == 0 ]]' _ "$RC" "$(called 'ss ')"
check "the site's real_ip lines are install.sh's for that list" \
  eq "$(realip)" "$(source "$INSTALL_SH"; real_ip_lines "10.107.3.66 10.107.3.0/28")"
check "  X-Forwarded-Host added, nginx tested and reloaded" \
  bash -c '[[ $1 == 1 && $2 == 1 && $3 == 1 ]]' _ "$(xfh_lines)" "$(called 'nginx -t')" "$(called 'systemctl reload nginx')"
new_sandbox < <(old_site)
TRUSTED_PROXIES=none run
check "none: install.sh's none line, no real_ip directive left" \
  bash -c '[[ $1 == 0 ]] && [[ "$2" == "$3" ]]' _ "$RC" "$(realip)" "$(source "$INSTALL_SH"; real_ip_lines none)"
run
check "  and a re-run keeps it" bash -c '[[ $1 == 0 ]] && grep -qF "the site says TRUSTED_PROXIES=none" <<< "$2" && grep -q "nothing to change" <<< "$2"' _ "$RC" "$OUT"
for bad in '10.1.2.3; include /etc/passwd' 300.1.1.1 10.0.0.0/33 proxy.example none,10.1.2.3; do
  new_sandbox < <(old_site)
  conns 10.107.3.66:50044 > "$T/ss"
  TRUSTED_PROXIES="$bad" run
  check "refused, and named: $bad" bash -c '(( $1 != 0 )) && grep -qF "TRUSTED_PROXIES: '"'"'" <<< "$2" && grep -qF "is not an address or a range" <<< "$2" && grep -qF "Nothing changed." <<< "$2"' _ "$RC" "$OUT"
  check "  nothing watched" eq "$(called 'ss ')" 0
  check "  the site untouched (X-Forwarded-Host not added either), no backup, no nginx -t, no reload" untouched
done

section "X-Forwarded-Host: added once, after Host; duplicates go; a location's own left alone"
new_sandbox < <(grep -v '^    proxy_set_header X-Forwarded-Host ' "$FIXTURE")
run
check "added: one line, right after the server-level Host" \
  bash -c '[[ $1 == 0 && $2 == 1 ]] && [[ "$3" == "    proxy_set_header X-Forwarded-Host  \$host;" ]]' _ "$RC" "$(xfh_lines)" "$(line_after_host)"
check "  the site is the fixed one, byte for byte" cmp -s "$SITE" "$FIXTURE"
check "  nothing watched (the site is narrowed already)" eq "$(called 'ss ')" 0
cp -p "$SITE" "$T/before"
run
check "a second run changes nothing: no backup, no nginx -t, no reload" \
  bash -c '[[ $1 == 0 ]] && grep -q "nothing to change" <<< "$2" && [[ $3 == 1 && $4 == 0 && $5 == 0 ]]' _ "$RC" "$OUT" "$(backups)" "$(called 'nginx ')" "$(called 'systemctl ')"
check "  the site as the first run left it" unchanged
new_sandbox < <(awk '{ print } /^    proxy_set_header X-Forwarded-Host / { print "    proxy_set_header X-Forwarded-Host  $host;" }
  /^    location \/admin \{/ { print "        proxy_set_header X-Forwarded-Host $host;" }' "$FIXTURE")
run
check "a second at the server level: removed, the first kept" \
  bash -c '[[ $1 == 0 ]] && [[ $(grep -c "^    proxy_set_header X-Forwarded-Host  \$host;$" "$2") == 1 ]]' _ "$RC" "$SITE"
check "  the one in location /admin left alone" eq "$(grep -c '^        proxy_set_header X-Forwarded-Host \$host;$' "$SITE")" 1
check "  it says so" hasF "X-Forwarded-Host is set 2 times at the server level: the first kept, the others removed" "$OUT"
new_sandbox < <(sed 's#^    proxy_set_header X-Forwarded-Host  \$host;#    proxy_set_header X-Forwarded-Host  $http_x_forwarded_host;#' "$FIXTURE")
run
check "set from something else than \$host: left, with a warning" \
  bash -c '[[ $1 == 0 ]] && grep -qF "WARNING: X-Forwarded-Host is set from \$http_x_forwarded_host" <<< "$2"' _ "$RC" "$OUT"
check "  untouched" untouched

section "nginx -t refuses the changed site: put back, no reload, exit 1"
new_sandbox < <(old_site)
conns 10.107.3.66:50044 > "$T/ss"
export FAKE_NGINX_REFUSE='X-Forwarded-Host'
run
unset FAKE_NGINX_REFUSE
check "ends with 1" eq "$RC" 1
check "the site as it was, byte for byte" unchanged
check "  no backup left beside it (it is the site again)" eq "$(backups)" 0
check "nginx tested, not reloaded" bash -c '[[ $1 == 1 && $2 == 0 ]]' _ "$(called 'nginx -t')" "$(called 'systemctl ')"
check "it says so, with nginx's own words" bash -c 'grep -qF "nginx -t refused the changed site, so it was put back as it was, and nginx was not reloaded." <<< "$1" && grep -qF "[emerg] unknown directive" <<< "$1"' _ "$OUT"

section "the reload fails: the site stays changed (it is valid), exit 1"
new_sandbox < <(old_site)
conns 10.107.3.66:50044 > "$T/ss"
FAKE_RELOAD_RC=1 run
check "ends with 1, says so, the old site kept beside it" \
  bash -c '[[ $1 == 1 ]] && grep -qF "nginx did not reload" <<< "$2" && [[ $3 == 1 ]]' _ "$RC" "$OUT" "$(backups)"
check "  the site changed" cmp -s "$SITE" "$FIXTURE"

section "neither root nor a site it can write; no site; not install.sh's site"
if [[ "$(id -u)" != 0 ]]; then
  new_sandbox < <(old_site)
  conns 10.107.3.66:50044 > "$T/ss"
  chmod a-w "$SITE"
  run
  check "a site it can't write: refused, as root's job, nothing changed" \
    bash -c '(( $1 != 0 )) && grep -qF "run it as root" <<< "$2"' _ "$RC" "$OUT"
  check "  untouched" untouched
else
  section "  (as root: the unwritable site is skipped)"
fi
new_sandbox < /dev/null
rm -f "$SITE"
run
check "no site: ends with 0, says there is nothing to do" bash -c '[[ $1 == 0 ]] && grep -qF "no site at" <<< "$2"' _ "$RC" "$OUT"
new_sandbox < <(old_site; printf 'server {\n    listen 80;\n}\n')
conns 10.107.3.66:50044 > "$T/ss"
run
check "two server blocks: left as it is, with a warning" bash -c '[[ $1 == 0 ]] && grep -qF "has 2 server blocks" <<< "$2"' _ "$RC" "$OUT"
check "  untouched" untouched
check "an argument: refused with the usage" bash -c 'out="$(bash "$1" --now 2>&1)"; [[ $? == 2 ]] && grep -q "^usage: " <<< "$out"' _ "$SCRIPT"

section "with mawk (Ubuntu's default awk)"
if command -v mawk > /dev/null; then
  mkdir -p "$ROOT/mawk"; ln -sf "$(command -v mawk)" "$ROOT/mawk/awk"
  new_sandbox < <(old_site)
  conns 10.107.3.66:50044 127.0.0.1:5555 > "$T/ss"
  OUT="$(PATH="$ROOT/mawk:$ROOT/bin:$PATH" bash "$SCRIPT" 2>&1)"; RC=$?
  check "the old site, one peer: the fixed one, byte for byte" bash -c '[[ $1 == 0 ]] && cmp -s "$2" "$3"' _ "$RC" "$SITE" "$FIXTURE"
  new_sandbox < <(awk '{ print } /^    proxy_set_header X-Forwarded-Host / { print "    proxy_set_header X-Forwarded-Host  $host;" }' "$FIXTURE")
  OUT="$(PATH="$ROOT/mawk:$ROOT/bin:$PATH" bash "$SCRIPT" 2>&1)"; RC=$?
  check "a duplicate X-Forwarded-Host: removed" bash -c '[[ $1 == 0 ]] && cmp -s "$2" "$3"' _ "$RC" "$SITE" "$FIXTURE"
else
  section "  skipped: no mawk here"
fi

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
(( FAIL == 0 ))

#!/usr/bin/env bash
#
# nginx-real-ip.sh — give the admin's nginx site, on a box installed before 2026-12-25, what install.sh writes now:
# a visitor's address taken from X-Forwarded-For only on the connections of the proxy in front (the cloud's
# ingress), and X-Forwarded-Host set from Host, never a client's own.
#
# The Genie manager upgrades a box in place without install.sh, so a box installed before then keeps
# `set_real_ip_from 10.0.0.0/8;` in its site: any host on the cloud's private network can reach :3000 and choose the
# address the admin sees (its logins log and throttle it; the connector's MCP_ALLOWED_FROM and the outside agents'
# allowed addresses go by it). The manager's re-apply runs this; on its own:
#
#   sudo /opt/project/deploy/nginx-real-ip.sh
#   sudo TRUSTED_PROXIES=10.107.3.66 /opt/project/deploy/nginx-real-ip.sh   # when it says it couldn't tell
#
# Idempotent: a site already right is not touched, nginx not reloaded. What it does:
#
#   1. Whom nginx believes (set_real_ip_from). TRUSTED_PROXIES, when given, is checked as install.sh checks it
#      (addresses or ranges, spaces or commas, or none) and wins, as in install.sh: it replaces 10.0.0.0/8 or the
#      site's own list (so the same command puts right a wrong narrowing). It is not applied to a site that says
#      `# TRUSTED_PROXIES=none` or has no set_real_ip_from at all, which are left as they are. Without it, a site
#      that names a list of its own (anything but 10.0.0.0/8 alone: its owner's, install.sh's, this script's) is
#      left as it is too; one with 10.0.0.0/8 makes it watch who is connected to :3000 for about 20 s (ss; the
#      admin was just restarted and browsers reconnect), leaving out loopback and this machine's own addresses.
#      When every connection comes from one address, inside 10.0.0.0/8, that one is the proxy in front and it
#      believes it only. Seeing nobody, more than one, or one outside 10.0.0.0/8 (believing that one would trust a
#      peer nginx doesn't trust now), it leaves 10.0.0.0/8 and prints a WARNING with what it saw and the command
#      to set it.
#      It never guesses: believing the wrong address makes every visitor look like that one (the connector
#      refuses everyone, one login throttle for all), until the site names the right one.
#   2. `proxy_set_header X-Forwarded-Host  $host;` at the server level, after its Host line, when missing; a second
#      one at that level goes.
#   3. Only when the site changed: a copy of it beside it (ft-admin.bak-<time>), nginx -t, systemctl reload nginx.
#      A site nginx -t refuses is put back as it was, nginx isn't reloaded, and it ends with 1.
#
# Knobs: TRUSTED_PROXIES, NGINX_DIR (/etc/nginx: the site is $NGINX_DIR/sites-available/ft-admin, the one
# install.sh writes), SITE_PORT (3000), WATCH_LOOKS (6) and WATCH_EVERY (4 s): how many looks, how far apart.
#
# install.sh's own helpers do the TRUSTED_PROXIES check, the site's real_ip lines and the output: this sources it as
# deploy/tests do (sourced, it runs nothing), so the two check and write the same way. It needs install.sh beside it.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ME="$HERE/$(basename "${BASH_SOURCE[0]}")"
case "${1:-}" in
  "") ;;
  -h|--help) sed -n '2,/^[^#]/s/^# \{0,1\}//p' "$ME"; exit 0 ;;
  *) printf 'usage: sudo [TRUSTED_PROXIES=<address>] %s\n' "$ME" >&2; exit 2 ;;
esac
[[ -f "$HERE/install.sh" ]] || { printf 'ERROR: %s takes its helpers from install.sh, which is not beside it.\n' "$ME" >&2; exit 1; }
set --
# shellcheck source=install.sh
. "$HERE/install.sh"     # valid_proxy, trusted_proxies, site_trusted_proxies, real_ip_lines; log, ok, warn, die

SITE="$NGINX_DIR/sites-available/ft-admin"
SITE_PORT="${SITE_PORT:-3000}"
WATCH_LOOKS="${WATCH_LOOKS:-6}"
WATCH_EVERY="${WATCH_EVERY:-4}"
WIDE="10.0.0.0/8"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# The site's server-level directives (inside its server { }, outside the locations), by brace depth.
#   scan: "<server blocks> <Host lines> <X-Forwarded-Host lines> <the first one's value>"
#   edit: the site with the real_ip directives replaced by the file `block` (when given) where the first of them
#         was; with `xfh`, X-Forwarded-Host after Host when the scan found none (has_xfh), any but the first gone.
SITE_AWK='
function nesting(s,   t) { t = s; sub(/#.*/, "", t); return gsub(/[{]/, "{", t) - gsub(/[}]/, "}", t) }
{
  line = $0; l = tolower(line); top = (d == 1)
  if (d == 0 && l ~ /^[[:space:]]*server[[:space:]]*[{]/) servers++
  d += nesting(line)
  realip = top && l ~ /^[[:space:]]*(set_real_ip_from|real_ip_header|real_ip_recursive)[[:space:]]/
  host = top && l ~ /^[[:space:]]*proxy_set_header[[:space:]]+host[[:space:]]/
  xfwd = top && l ~ /^[[:space:]]*proxy_set_header[[:space:]]+x-forwarded-host[[:space:]]/
  if (mode == "scan") {
    if (host) hosts++
    if (xfwd && !xfhs++) { v = line; sub(/^[[:space:]]*[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+/, "", v); sub(/[[:space:]]*;.*$/, "", v) }
    next
  }
  if (realip && block != "") {
    if (!placed) { while ((getline b < block) > 0) print b; close(block); placed = 1 }
    next
  }
  if (xfwd && xfh && seen++) next
  print line
  if (host && xfh && !has_xfh && !added) { match(line, /^[[:space:]]*/); print substr(line, 1, RLENGTH) "proxy_set_header X-Forwarded-Host  $host;"; added = 1 }
}
END { if (mode == "scan") printf "%d %d %d %s\n", servers, hosts, xfhs, v }
'
site_awk() {   # site_awk scan|edit <site> [name=value...]
  local mode="$1" site="$2" a; shift 2
  local -a vars=(-v "mode=$mode")
  for a in "$@"; do vars+=(-v "$a"); done
  awk "${vars[@]}" "$SITE_AWK" "$site"
}
note() { printf '  - %s\n' "$*"; }

# This machine's addresses, one a line.
own_addresses() {
  local out
  if out="$(ip -o addr show 2>/dev/null)" && [[ -n "$out" ]]; then
    awk '{ sub(/\/.*/, "", $4); print $4 }' <<< "$out"
  else
    hostname -I 2>/dev/null | tr -s ' ' '\n' || true
  fi
}
# The peer of each established TCP connection to :$SITE_PORT, one address a line.
port_peers() {
  { ss -Htn state established "( sport = :$SITE_PORT )" 2>/dev/null || true; } | awk '{
    a = $NF
    if (a ~ /^\[/) { sub(/^\[/, "", a); sub(/\]:[0-9]+$/, "", a) } else sub(/:[0-9]+$/, "", a)
    sub(/%.*/, "", a)
    if (a ~ /^::ffff:[0-9.]+$/) sub(/^::ffff:/, "", a)
    if (a != "") print a
  }'
}
# WATCH_LOOKS looks, WATCH_EVERY s apart: "<address> <looks it was in> self|peer" a line, self for loopback and this
# machine's own.
watch_peers() {
  local i looks="$WORK/looks"
  : > "$looks"
  for ((i = 1; i <= WATCH_LOOKS; i++)); do
    port_peers | sort -u >> "$looks"
    if (( i < WATCH_LOOKS )); then sleep "$WATCH_EVERY"; fi
  done
  awk -v own="$(own_addresses | tr '\n' ' ')" '
    BEGIN { n = split(own, o, " "); for (i = 1; i <= n; i++) mine[o[i]] = 1 }
    { looks[$1]++ }
    END { for (a in looks) print a, looks[a], ((a in mine) || a ~ /^127\./ || a == "::1") ? "self" : "peer" }
  ' "$looks" | sort
}
in_wide() { [[ "$1" =~ ^10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ ]] && valid_proxy "$1"; }
seen_list() { awk -v n="$WATCH_LOOKS" -v k="$1" '$3 == k { printf "%s%s (%d of %d looks)", s, $1, $2, n; s = ", " }' "$WORK/peers"; }

main() {
  log "nginx: the proxy the admin's site believes X-Forwarded-For from, and X-Forwarded-Host ($SITE)"
  if [[ ! -f "$SITE" ]]; then
    warn "no site at $SITE: nothing to do here (install.sh writes it when it installs the box)."
    return 0
  fi

  # TRUSTED_PROXIES, when given: checked before anything else, as install.sh checks it.
  local given=""
  if [[ -n "${TRUSTED_PROXIES:-}" && -n "${TRUSTED_PROXIES//[[:space:],]/}" ]]; then
    given="$(trusted_proxies)" \
      || die "TRUSTED_PROXIES: '$given' is not an address or a range (e.g. 10.107.3.66 or 10.107.3.0/24, or none). Nothing changed."
  fi

  local scan servers hosts xfhs xfh_value
  scan="$(site_awk scan "$SITE")"
  read -r servers hosts xfhs xfh_value <<< "$scan"
  if [[ "$servers" != 1 ]]; then
    warn "WARNING: $SITE has $servers server blocks, not install.sh's one: left as it is. Nothing changed."
    return 0
  fi

  # 1. set_real_ip_from
  local current new=""
  if current="$(site_trusted_proxies)"; then
    if [[ "$current" == none ]]; then
      ok "the site says TRUSTED_PROXIES=none (nothing in front of nginx, which keeps each connection's own address): left as it is"
      [[ -z "$given" ]] || warn "TRUSTED_PROXIES=$given not applied: the site says none. To change it, edit the site, then nginx -t && systemctl reload nginx."
    elif [[ -n "$given" && "$given" != "$current" ]]; then
      new="$given"
      ok "TRUSTED_PROXIES=$given, given: written in place of the site's own list ($current)"
    else
      ok "nginx believes X-Forwarded-For from $current only (the site's own list): left as it is"
      [[ " $current " != *" $WIDE "* ]] || warn "WARNING: that list has $WIDE in it: any host on the private network can choose the address the admin sees."
    fi
  elif grep -Eq "^[[:space:]]*set_real_ip_from[[:space:]]+${WIDE//./\\.}[[:space:]]*;" "$SITE"; then
    if [[ -n "$given" ]]; then
      new="$given"
      if [[ "$new" == none ]]; then ok "TRUSTED_PROXIES=none, given in place of $WIDE: nginx will keep each connection's own address"
      else ok "TRUSTED_PROXIES=$new, given in place of $WIDE: X-Forwarded-For believed from that only"; fi
    else
      local secs=$(( (WATCH_LOOKS - 1) * WATCH_EVERY )) peers self one
      note "set_real_ip_from $WIDE: any host on the private network can choose the address the admin sees. Watching who is connected to :$SITE_PORT for $secs s..."
      watch_peers > "$WORK/peers"
      peers="$(awk '$3 == "peer" { n++ } END { print n + 0 }' "$WORK/peers")"
      self="$(seen_list self)"
      one="$(awk '$3 == "peer" { print $1 }' "$WORK/peers")"
      if [[ "$peers" == 1 ]] && in_wide "$one"; then
        new="$one"
        ok "every connection to :$SITE_PORT from another machine came from $(seen_list peer): X-Forwarded-For believed from $new only, in place of $WIDE"
      else
        if [[ "$peers" == 0 ]]; then
          [[ -z "$self" ]] || self=" (only this machine's own: $self)"
          warn "WARNING: no connection to :$SITE_PORT from another machine in $secs s$self."
        elif [[ "$peers" == 1 ]]; then
          warn "WARNING: every connection to :$SITE_PORT came from $(seen_list peer), outside $WIDE: believing it would trust a peer nginx doesn't trust now."
        else
          warn "WARNING: connections to :$SITE_PORT came from more than one address in $secs s: $(seen_list peer). Which one is the proxy in front isn't clear."
        fi
        warn "  set_real_ip_from $WIDE is left as it is: any host on the private network can still choose the address the admin sees."
        warn "  Set it once you know the proxy in front of nginx (the cloud's ingress; none when nothing is in front):"
        warn "    sudo TRUSTED_PROXIES=<its address> $ME"
      fi
    fi
  else
    ok "no set_real_ip_from in the site: nginx keeps each connection's own address. Left as it is."
    [[ -z "$given" ]] || warn "TRUSTED_PROXIES=$given not applied: the site has no set_real_ip_from to replace. To add them, edit the site, then nginx -t && systemctl reload nginx."
  fi

  # 2. X-Forwarded-Host
  local fix_xfh=0
  if (( xfhs > 1 )); then
    fix_xfh=1; ok "X-Forwarded-Host is set $xfhs times at the server level: the first kept, the others removed"
  elif (( xfhs == 1 )); then
    if [[ "$xfh_value" == '$host' ]]; then ok "X-Forwarded-Host: set from \$host already"
    else warn "WARNING: X-Forwarded-Host is set from $xfh_value, not \$host: left as its owner set it."; fi
  elif (( hosts == 0 )); then
    warn "WARNING: no server-level 'proxy_set_header Host' in the site: X-Forwarded-Host not added (install.sh sets both)."
  else
    fix_xfh=1; ok "X-Forwarded-Host: not set; added after Host, from \$host (a client's own no longer reaches the app)"
  fi

  # 3. The change, if any
  local block="" changed="$WORK/ft-admin"
  if [[ -n "$new" ]]; then block="$WORK/real-ip"; real_ip_lines "$new" > "$block"; fi
  site_awk edit "$SITE" block="$block" xfh="$fix_xfh" has_xfh="$xfhs" > "$changed"
  if cmp -s "$SITE" "$changed"; then
    ok "nothing to change in $SITE"
    return 0
  fi
  [[ -w "$SITE" && -w "$(dirname "$SITE")" ]] || die "can't write $SITE: run it as root (sudo $ME). Nothing changed."
  local backup
  backup="$SITE.bak-$(date +%Y%m%d-%H%M%S)"
  [[ ! -e "$backup" ]] || backup="$backup.$$"
  cp -p "$SITE" "$backup"
  cat "$changed" > "$SITE"
  ok "changed (the site as it was: $backup):"
  { diff "$backup" "$SITE" || true; } | sed -n 's/^</    -/p; s/^>/    +/p'
  local out
  if ! out="$(nginx -t 2>&1)"; then
    printf '%s\n' "$out" | sed 's/^/    /'
    if cat "$backup" > "$SITE"; then
      rm -f "$backup"
      die "nginx -t refused the changed site, so it was put back as it was, and nginx was not reloaded."
    fi
    die "nginx -t refused the changed site, and it could not be put back: the site as it was is $backup (nginx was not reloaded)."
  fi
  ok "nginx -t: the configuration is valid"
  systemctl reload nginx \
    || die "nginx did not reload (systemctl status nginx): the site is changed and valid, and applies at its next start. The site as it was: $backup"
  ok "nginx reloaded"
}

main

#!/usr/bin/env bash
#
# admin-release.sh — build a release of the admin from one commit, never from the working tree.
#
# Several agents edit /opt/project at once, all day: a build there ships whatever is half-written in it (on
# 2026-12-16 a deploy compiled two agents' unfinished files, one with a query on a table whose migration hadn't run).
# This builds what is committed instead, in a folder of its own:
#
#   admin-release.sh build --commit SHA --into DIR [--migrate] [--repo DIR] [--modules-from DIR] [--env-from DIR]
#
#   DIR/admin/       `git archive SHA admin`: the commit's files and nothing else (no .git, so nothing to commit
#                    into, and git finds no repository to ask for its HEAD). Kept from DIR's last build: node_modules
#                    and .next-prod/cache (the webpack cache stays valid because DIR's path never changes).
#   node_modules     hard links to the checkout's (--modules-from, default <repo>/admin) when what is installed there
#                    is exactly what this commit's package-lock.json says, so no copy and no download; otherwise an
#                    `npm ci` of its own. Hard links, not a symlink: an npm install in the checkout later replaces
#                    files there and never reaches a release.
#   .env*            links to the checkout's (--env-from): the secrets live there, untracked, and stay the one copy.
#   .next-prod       `next build --webpack` with the production base path, ADMIN_BUILD_COMMIT=SHA (next.config.ts
#                    bakes it in as ADMIN_BUILT_COMMIT: the toolbar's "what is live"); checked to be in the build.
#   --migrate        then this commit's drizzle/ migrations (after the build: a build that fails changes nothing, not
#                    even the database; before the switch: the new code never runs without its tables).
#   DIR/RELEASE      "SHA <epoch>", written last: a folder without it is not a release.
#
# Run as the admin's user, never root. /usr/local/bin/admin-ctl's deploy takes this file from the commit it deploys
# (the steps are that commit's own), runs it in a capped scope, then switches admin.service to DIR and restarts it
# (admin-ctl serve). By hand, it makes a check build that nothing serves. deploy/README.md "Deploys" says more.
set -euo pipefail
umask 022

die() { echo "admin-release: $*" >&2; exit 1; }
step() { echo "--- $* ---"; }

[ "$(id -u)" != 0 ] || die "runs as the admin's user, not root"
[ "${1:-}" = build ] || die "usage: admin-release.sh build --commit SHA --into DIR [--migrate] [--repo DIR] [--modules-from DIR] [--env-from DIR]"
shift

REPO=/opt/project
COMMIT="" INTO="" MIGRATE=0 MODULES_FROM="" ENV_FROM=""
while [ $# -gt 0 ]; do
  case "$1" in
    --commit) COMMIT="${2:-}"; shift 2 ;;
    --into) INTO="${2:-}"; shift 2 ;;
    --migrate) MIGRATE=1; shift ;;
    --repo) REPO="${2:-}"; shift 2 ;;
    --modules-from) MODULES_FROM="${2:-}"; shift 2 ;;
    --env-from) ENV_FROM="${2:-}"; shift 2 ;;
    *) die "unknown argument: $1" ;;
  esac
done
MODULES_FROM="${MODULES_FROM:-$REPO/admin}"
ENV_FROM="${ENV_FROM:-$REPO/admin}"

[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "--commit takes a full commit id"
git -C "$REPO" cat-file -e "$COMMIT^{commit}" 2>/dev/null || die "no commit $COMMIT in $REPO"
[ -n "$INTO" ] || die "--into is missing"
INTO="$(realpath -m -- "$INTO")"
REPO_REAL="$(realpath -m -- "$REPO")"
# Everything under DIR/admin but two folders is deleted below: never a folder of the checkout, never one this short.
case "$INTO/" in
  "$REPO_REAL"/*) die "--into must be outside the repository ($INTO)" ;;
esac
[ "$(printf '%s' "$INTO" | tr -cd / | wc -c)" -ge 2 ] || die "--into is too close to / ($INTO)"

A="$INTO/admin"
step "release of ${COMMIT:0:12} in $INTO"
rm -f "$INTO/RELEASE"
mkdir -p "$A"
find "$A" -mindepth 1 -maxdepth 1 ! -name node_modules ! -name .next-prod -exec rm -rf -- {} +
git -C "$REPO" archive --format=tar "$COMMIT" admin | tar -x -C "$INTO"
[ -f "$A/package.json" ] && [ -f "$A/package-lock.json" ] || die "$COMMIT has no admin/package.json and package-lock.json"
for f in .env .env.local .env.production .env.production.local; do
  if [ -e "$ENV_FROM/$f" ] && [ ! -e "$A/$f" ]; then ln -s -- "$ENV_FROM/$f" "$A/$f"; fi
done

# Whether $1/node_modules holds exactly what the lockfile $2 says: npm's own record of what it installed there
# (node_modules/.package-lock.json) against the lockfile, package by package; optional ones for other platforms are
# in the lockfile and rightly not installed.
modules_match() {
  [ -f "$1/node_modules/.package-lock.json" ] || return 1
  node -e '
    const fs = require("fs");
    const [lockFile, installedFile] = process.argv.slice(1);
    const want = JSON.parse(fs.readFileSync(lockFile, "utf8")).packages || {};
    const have = JSON.parse(fs.readFileSync(installedFile, "utf8")).packages || {};
    delete want[""];
    const key = (p) => JSON.stringify([p.version, p.resolved, p.integrity, p.link]);
    for (const [name, p] of Object.entries(want)) {
      if (!have[name]) { if (p.optional) continue; process.exit(1); }
      if (key(have[name]) !== key(p)) process.exit(1);
    }
    for (const name of Object.keys(have)) if (!(name in want)) process.exit(1);
  ' "$2" "$1/node_modules/.package-lock.json"
}

lock="$(sha256sum "$A/package-lock.json" | cut -d' ' -f1)"
if [ "$(cat "$A/node_modules/.release-lock" 2>/dev/null || true)" = "$lock" ]; then
  step "packages: as installed here for this package-lock.json"
else
  rm -rf -- "$A/node_modules"
  if modules_match "$MODULES_FROM" "$A/package-lock.json" && cp -al -- "$MODULES_FROM/node_modules" "$A/node_modules"; then
    step "packages: hard links to $MODULES_FROM/node_modules (the same package-lock.json)"
  else
    rm -rf -- "$A/node_modules"
    step "packages: npm ci (package-lock.json differs from what $MODULES_FROM has installed)"
    # (without NODE_ENV: production would leave out the dev packages the build needs)
    (cd "$A" && env -u NODE_ENV npm ci --no-audit --no-fund --prefer-offline)
  fi
  echo "$lock" > "$A/node_modules/.release-lock"
fi

step "next build --webpack (memory available: $(awk '/^MemAvailable/ { printf "%d MB", $2 / 1024 }' /proc/meminfo))"
rm -f "$A/.next-prod/BUILD_ID"
# webpack, not Turbopack: Next 16's default production build fails to prerender /_global-error; -u TURBOPACK so an
# inherited TURBOPACK=1 can't collide with --webpack.
(cd "$A" && env -u TURBOPACK APP_BASE_PATH=/admin NEXT_PUBLIC_BASE_PATH=/admin APP_DIST_DIR=.next-prod \
  NODE_ENV=production ADMIN_BUILD_COMMIT="$COMMIT" node node_modules/next/dist/bin/next build --webpack)
[ -f "$A/.next-prod/BUILD_ID" ] || die "next build left no .next-prod/BUILD_ID"
grep -rqF -- "$COMMIT" "$A/.next-prod/server" || die "the build doesn't carry its commit (next.config.ts reads ADMIN_BUILD_COMMIT)"

if [ "$MIGRATE" = 1 ]; then
  step "drizzle-kit migrate (this commit's drizzle/)"
  (cd "$A" && node node_modules/.bin/drizzle-kit migrate)
fi

echo "$COMMIT $(date +%s)" > "$INTO/RELEASE"
step "release ${COMMIT:0:12} ready in $INTO"

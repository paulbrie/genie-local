import { execFileSync } from "node:child_process";

import type { NextConfig } from "next";

// The commit a production build is made from, baked in so the toolbar can tell
// when this checkout has commits the running admin doesn't (src/lib/admin-update.ts).
// Commits made on this box and pushed never put GitHub ahead, so without it there
// was nothing to offer. Empty in dev: it reloads from the working copy anyway.
// A deploy builds a release exported from the commit (ops/admin-release.sh), with
// no .git for git to read HEAD from, and says which one in ADMIN_BUILD_COMMIT.
const BUILT_COMMIT = (() => {
  if (process.env.NODE_ENV !== "production") return "";
  if (/^[0-9a-f]{40}$/.test(process.env.ADMIN_BUILD_COMMIT ?? "")) return process.env.ADMIN_BUILD_COMMIT as string;
  try {
    // (stderr dropped: a release has no .git, and git would say so at every start)
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: import.meta.dirname, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
})();

// Public hostnames this app is served under. There is NO hardcoded domain: the
// setup wizard (deploy/setup-server.mjs) detects the host the box is reached at
// and the installer bakes it into the systemd units as APP_PUBLIC_HOSTS
// (comma-separated). nginx terminates TLS and proxies to :3002 (prod) / :3003
// (dev). Both the dev-origin allowlist and the Server Actions CSRF allowlist
// must include every domain the app is reached at, or Next 16 blocks /_next/*
// dev resources (403) and Server Actions (CSRF).
const PUBLIC_HOSTS = (process.env.APP_PUBLIC_HOSTS ?? "")
  .split(",")
  .map((h) => h.trim())
  .filter(Boolean);

const nextConfig: NextConfig = {
  // Served behind Nginx at https://<public-host>/admin (prod) and /admin-dev
  // (the hot-reload dev instance). Dev runs from this working copy, prod from a
  // release of a commit (ops/admin-ctl, ops/admin-release.sh); they differ only
  // by env, set per systemd unit:
  //   prod → APP_BASE_PATH=/admin      APP_DIST_DIR=.next-prod  (next start :3002)
  //   dev  → APP_BASE_PATH=/admin-dev  APP_DIST_DIR=.next-dev   (next dev   :3003)
  // Separate distDir keeps `next dev` and `next build/start` from clobbering
  // each other's `.next`. Defaults preserve the original single-instance setup.
  // next/link, router, and static assets are automatically prefixed with basePath.
  basePath: process.env.APP_BASE_PATH ?? "/admin",
  distDir: process.env.APP_DIST_DIR ?? ".next",
  env: { ADMIN_BUILT_COMMIT: BUILT_COMMIT },
  // We run `next dev` behind the nginx proxy on a different host than the dev
  // server's own origin. Next 16's dev server blocks cross-origin requests to
  // /_next/* dev resources with a 403 unless the public host is allowlisted —
  // without this, client chunks fail to load and every client component hangs
  // on "loading…". (Dev-only setting; ignored by `next start`.)
  allowedDevOrigins: PUBLIC_HOSTS,
  // ws, bundled, gets a stub for its optional `bufferutil` and every client frame
  // of 48+ bytes throws "b.mask is not a function" (the Slack bot's Socket Mode
  // acks). Loaded from node_modules it works, as in server.mjs.
  serverExternalPackages: ["ws"],
  experimental: {
    // The app is reached via a proxy on a different host/port than the app's
    // own origin, so allow Server Actions from the public domain (CSRF guard).
    serverActions: {
      allowedOrigins: PUBLIC_HOSTS,
    },
    // Dev only. Next's MCP endpoint (on by default since 16.4) writes every browser console line to
    // <distDir>/logs/next-development.log, which the dev server watches here (distDir is .next-dev): each line
    // rebuilt and reloaded the page, which logged again, four reloads a second on any page of /admin-dev.
    mcpServer: false,
  },
};

export default nextConfig;

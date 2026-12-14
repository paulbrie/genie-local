# Project portal: implementation plan

Goal (from the board "Spiridush Chrome Plugin"): **let users manage a project from outside the Spiridush server.**
The users are not technical. Before a dev increment reaches prod, its build is tested so it cannot break prod.

Written 2026-12-08; verified the same day (ticket #475 of genie-local has the findings). Status words used below:

- **verified**: run end to end on a test instance (`admin/scripts/portal-e2e.mjs`: 51 checks over HTTP against the
  bridge, with its own throwaway projects and users; the Access tab and the portal page driven in a real browser).
  Uncommitted until Paul says so.
- **in tree**: code exists in the working tree, not run end to end.
- **to do**: nothing written yet.

## 1. Decisions already taken on the board

| Decision | Consequence |
| --- | --- |
| One bridge is the only way in; dev is never exposed | Everything outside users do goes through `/api/portal/*` on the admin |
| The owner decides who gets access | Per-project invitations with a role, revocable |
| Bridge page first, Chrome extension second, no desktop app | The UI is a web page (`/portal`), installable as a web app |
| No remote WASM core | The extension is a thin side-panel shell that frames `/portal`; the UI is always the server's latest with no reinstall, and the Web Store's "no remote code" rule holds |
| Non-technical users | Plain words only (Requested, Being built, Ready to try, Live); Web Store is the only realistic install path for the extension |

## 2. Parts

### Part A: access (owner side) — verified

- Tables `portal_users` (name, email, role, token hash, revoked_at, last_seen_at) and `portal_audit`
  (who, what, ticket, detail, ip): `admin/drizzle/0030_portal.sql`, `src/db/schema.ts`.
- Roles, each including the one before: `read` (look + chat), `ticket` (file requests, comment),
  `delegate` (start an agent). Rules in `src/lib/portal/core.ts`.
- A project's **Access** tab: invite, change role, revoke, see the audit log
  (`src/app/projects/[slug]/access/`, `src/components/portal/access-panel.tsx`).
- The invitation is a link `https://<server>/admin/portal#<token>`; only the token's hash is stored.

Done: migration 0030 is applied to the admin's database (prod and dev share it); invite → link → portal → revoke →
the link stops at once, checked in a browser. Shipping needs `admin-ctl deploy --migrate` on another box only.

### Part B: the bridge (API) — verified

`/api/portal/*`, reachable signed out, answering only to an invitation's token (`src/lib/portal/db.ts`,
`src/lib/proxy-rules.ts`, `src/proxy.ts`):

| Route | Role | What |
| --- | --- | --- |
| `GET me` | read | who I am, project, role |
| `GET/POST tickets`, `GET tickets/[id]` | read / ticket | the project's requests in plain status; file one, with page URL and screenshot |
| `POST tickets/[id]/comments` | ticket | comment; reaches the working agent only for `delegate` |
| `POST tickets/[id]/start` | delegate | a new agent on the ticket, 2 at most per project |
| `POST chat` | read | Claude with **no tools**, fed the README, tickets and recent changes only, so no file (`.env`) can leak |
| `GET files/[id]` | read | a ticket's attachments |
| `DELETE tickets/[id]` | ticket | one's own request (its note names them), unless someone is building it |
| `POST restart` | ticket | the test version: stop its dev run, clear `.next`, start it again; only where the owner's switch is on (`src/lib/portal/restart.ts`) |

Guards: per-user rate limits per action, a bad-token limit per address, every action in the audit log.

Progress for the outside user: while an agent is on a request that came from the portal, the live admin reads the
agent's screen every half minute and keeps one comment on the ticket up to date (author `progress`,
`src/lib/portal/progress.ts`, the words in `progress-core.ts`: the last tool call in plain words, or the first
sentence of the agent's own words, masked; a line per step, the step that goes on one line). The portal draws it as
the request's progress, the owner sees it on the ticket; a finished ticket gets a last line.

Done: typecheck and lint clean; `scripts/portal-e2e.mjs` (run it against a test instance: `--chat` asks the chat,
`--limits` spends an address's allowances) covers wrong / revoked / relinked tokens, an archived project, each role,
another project's ticket and file, uploads (count, size, SVG never served), the limits, the audit log. Fixed on the
way: the request list's message count and order (a drizzle correlated subquery rendered `"id"` unqualified), form
line endings, the note for agents no longer shown to the outside user, the owner's delegation notes (agent names,
models) kept off the portal's threads and chat, a client-sent bare-layout header stripped by the proxy. The security
review's result is on the ticket.

### Part C: the portal page — verified

`/portal` (`src/app/portal/page.tsx`, `src/components/portal/portal-app.tsx`): requests list, one request with
its thread, new request, chat. Rendered bare (no admin chrome), `frame-ancestors 'self' chrome-extension:`,
with a web manifest so Chrome offers "Install".

Done in a browser: the link (token leaves the address bar), the list in plain words, a request with a picture,
the request's page, revocation's message, phone width. Not tried: Chrome's "Install" (needs HTTPS: the live admin).

Several projects (2026-12-11): an invitation is for one project, so someone on several has a link for each, and
the page keeps every one opened or pasted on the device (`src/lib/portal/accounts.ts`, pure and tested; one
localStorage key, the single token of before taken over): the header's project name is a menu to the others and
to "Add a project…" (another link pasted); a link that stops working drops out with a notice, the next project
taking its place. Nothing changes on the server: each call carries the token of the project in use.

### Part D: the Chrome extension — in tree

`admin/portal-extension/` (Manifest V3): a side panel that iframes `/portal`, plus "Attach this page" (active
tab's URL, title, screenshot via `captureVisibleTab`, optional `<all_urls>` asked on first use). Server learned
from the invitation link. Downloadable as a zip from the Access tab (`/api/portal-extension`, `src/lib/zip.ts`).

Left to do:
1. Load unpacked and test the page ↔ shell messages and the screenshot on a real page.
2. Later, small additions the board listed: picked element, console errors.
3. Chrome Web Store (needs Paul): developer account, listing, privacy policy, permission justifications.
   Draft is in `admin/portal-extension/CHROMEWEBSTORE.md`. Until then it is developer mode only, so
   non-technical users use the page (Part C).

### Part E: release gate, dev → prod — to do

Nothing exists yet. Flow from the board:

1. An agent finishes a ticket on dev.
2. Production build + tests, in a capped memory scope (the box is shared).
3. Smoke test of the built app: it starts, key pages answer, migrations run on a **copy** of the prod db.
4. Not green: prod untouched, the ticket goes back to the agent with the failure.
5. Green (and approved, see open questions): back up the prod db, swap prod to the new build, keep the previous one.
6. Health check after the swap; on failure, automatic rollback to the previous build.

Steps:
1. Read how the next-starter projects run dev and prod today (Docker, `npm run dev` / `npm run prod`, ports)
   and write the gate as one script per project template, so it works with the admin down.
2. A `releases` table (project, commit, state, gate log, approved by, previous build) and a Releases view for the owner.
3. Tie it to the portal's statuses: today the code has Requested / Being built / Done. With the gate it becomes
   Requested → Being built → **Ready to try** (gate green, waiting for approval) → **Live** (swapped, healthy).
4. A failed gate never shows as an error to outside users: the request stays "Being built".
5. Done ahead of the gate (2026-12-08): the project's "One ticket at a time" switch (the Access tab, `projects.one_at_a_time`;
   `admin/src/lib/project-lock.ts`, the MCP's `lockingTask`): claims, delegations and the portal's Start work refuse a
   second ticket while one is in progress and held, so agents work a project's dev in order; and the rule in words in
   the root AGENTS.MD (work on dev, test the build, prod and its release are the owner's).

### Part F: ship

1. Commit Parts A to D once verified (the tree also holds unrelated changes: OOM shield, box-guard; commit those apart).
2. `admin-ctl deploy` (needs Paul).
3. Docs: `deploy/README.md` and `AGENTS.MD` (how an agent should treat a request that came from outside).

### Part G: the planning conversation — verified

Filing a request starts a conversation with Claude before anything is built (`src/lib/portal/discovery.ts`,
`discovery-core.ts`; `task_discovery`, migration 0035): it looks at the project (read-only, secrets denied, no MCP),
says what already works and what is missing, and asks two questions at a time with options the person picks with a
click; a few rounds later it checks for traps, states its assumptions and writes the plan up for the owner. Decided
with Paul on 2026-12-11: every new request (the person can skip: "build it as written"); the owner approves in the
admin (the ticket drawer's Plan section: Approve puts the plan on the ticket and frees it for Delegate; Send back
with a note; Skip); Claude reads the code (read-only, `.env*`, keys, `.git`, `.mcp.json` denied) and runs on Opus.
Until the plan is approved the request can't be started from either side. The portal shows "Being planned" and
"Awaiting approval"; the board's cards a pill. Left for later: a notice to the owner when a plan is ready (today the
pill and the audit log), bringing the planning to tickets filed in the admin itself.

## 3. Order

1. Verify and ship A + B + C: this alone meets the goal.
2. D by developer mode for Paul's own testing, Web Store submission in parallel.
3. E, starting with one project as the pilot.

## 4. Open questions for Paul

1. **Who approves a release**: the owner, the user who asked, or automatic when the gate is green? Suggested:
   the owner by default, with a per-project "automatic when green" switch.
2. "Ready to try" needs somewhere to try it. Dev is never exposed, so either a short-lived preview of the gated
   build behind the invitation token, or drop that status and go straight to Live.
3. Chrome Web Store account: under which name, and one listing for every Spiridush server (the build already allows it)?
4. Should chat questions and answers be kept (today only the question goes to the audit log)?

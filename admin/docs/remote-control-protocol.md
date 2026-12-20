# The Remote Control protocol

How a paired browser or computer talks with a Spiridush admin. The **hub** owns it: `server/browser-bridge.mjs`, in
the admin's own process (`server.mjs`), with the handshake's rules in `src/lib/browsers/proto-core.mjs`. Two clients
follow it:

- **Spiridush Bridge**, the Chrome extension (`extension/`, in this repo; the admin serves it as a zip). Its copy
  here is always in step with the hub, but an installed one is as old as its download.
- **Spiridush Desktop** (its own repo, `paulbrie/spiridush-desktop`; `src-tauri/src/bridge.rs`, `actions.rs`,
  `models.rs`), installed on people's computers at any version: it has no updater.

Everything below is what the code does today (hub protocol 1). "Changing it", at the end, is the rule for what
comes next.

## Transport

- One WebSocket per client at `<basePath>/browser-ws`, e.g. `wss://<host>/admin/browser-ws`. The extension builds it
  from the server address in its popup (`socketUrl` in background.js), the app from the one typed when pairing
  (`socket_url` in config.rs: `https://host/admin` → `wss://host/admin/browser-ws`).
- `server.mjs` routes it before its Origin and cookie checks: the client's Origin is `chrome-extension://…` or none,
  and it has no session. The pairing code, then the token, sent inside the socket, are its whole authentication.
- JSON text frames, the type in `t`. Unknown frames and unknown fields are ignored on both sides: the hub falls
  through its switch, the extension through its own, the app reads each frame as a `serde_json::Value` by field name
  (no struct, no `deny_unknown_fields`).
- The client's first frame is `claim` or `hello`, within 10 s of opening the socket, else the hub closes it 4401
  "no hello". Frames before that which are neither are ignored.
- The client sends `ping` every 20 s (the extension's service worker stays alive that way; proxies keep the socket);
  the hub answers `pong`.
- Frames up to 32 MiB (`maxPayload` in server.mjs): screenshots and page HTML come back through it.
- The client's address (`clientIpOf`: X-Real-IP, else the first X-Forwarded-For element, else the socket's) is used
  for claim throttling only.

## Pairing: `claim`

1. Someone signed in (or an agent with `BROWSERS_API_KEY`) asks `POST /api/browsers/pair-code` → `{code,
   expiresAt}`: 8 characters of `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, shown `XXXX-XXXX`, any case and separators
   accepted. Single use, 10 minutes, kept in the hub's memory: an admin restart loses the unused ones.
2. The client opens the socket and sends
   `{t: "claim", kind: "chrome" | "desktop", code, name, info, proto?}` (a missing or unknown `kind` is "chrome").
3. The hub answers `{t: "paired", id, name, token, proto, minProto}` and the socket is the pairing's connection from
   then on. `token`: 32 random bytes, base64url; only its SHA-256 (hex) is kept (`browser_links.token_hash`). `name`:
   the one sent (trimmed, 80 characters), else the computer's `info.hostname` (desktop; "Computer" without one), else
   "Chrome". `proto` and `minProto`: below.

Refusals, each a `refused` frame then the close:

- A client too old for the hub (`proto` below `minProto`): 4426, checked before the code, so the code isn't spent and
  no wrong try is counted. Updated, the same code pairs.
- A wrong or expired code: 4401 "wrong or expired code: …", and a try is counted for the address.
- 10 wrong tries from one address within 10 minutes of its first: 4429 "too many wrong codes: wait a few minutes"
  until that window ends.
- The database failing on the insert: 1011 (the code is spent).

Desktop's "Only my local models" is the app's own switch, set before it claims; the hub knows of it only through the
state.

## Reconnecting: `hello`

- On every later connection: `{t: "hello", token, info, proto?}` → `{t: "welcome", id, name, proto, minProto}`.
- The hub stores `info` (with the protocol it spoke) in `browser_links.info` at every hello, and touches
  `last_seen_at` (at most once a minute while connected).
- An unknown or revoked token: `refused` and 4401 "unknown or revoked pairing: pair this browser again".
- The database failing on the lookup: 1011, never 4401.
- A client too old for the hub: `refused` and 4426; its pairing stays, its info is stored (so the Remote Control
  page says to update it) and an `outdated` event goes to its ring.
- A second connection with the same pairing replaces the first: the hub fails the first's pending commands ("the
  browser reconnected") and closes it 4409.

`info` (`linkInfo` in proto-core.mjs; longer strings cut, anything else dropped): `userAgent` (300), `platform` (60),
`version` (30, the extension's or the app's version), and from the app `os` (80), `hostname` (120), `user` (80);
the hub adds `proto`.

## Frames

Client → hub (after `paired` or `welcome`):

| frame | fields | what the hub does |
|---|---|---|
| `ping` | | answers `pong` |
| `tabs` | `tabs`, `unshared` | the extension's shared tabs (200 kept) and how many aren't shared |
| `state` | `state` | the app's state (below), kept while connected; dropped (`{}`) over 20,000 characters of JSON |
| `event` | `kind`, `tabId?`, `data` | into the pairing's event ring (`kind` cut to 60 characters) |
| `chunk` | `id`, `head?`, `data?` (a string) | a piece of a command's answer (the app's `ollama`); restarts its timeout |
| `result` | `id`, `ok`, `data` or `error` (a string) | ends the command `id` |
| `unpair` | | the client unpaired itself: the row is revoked, an `unpaired` event, close 4401 "unpaired" |

Hub → client:

| frame | fields | when |
|---|---|---|
| `paired` | `id`, `name`, `token`, `proto`, `minProto` | a claim worked |
| `welcome` | `id`, `name`, `proto`, `minProto` | a hello worked |
| `pong` | | after a `ping` |
| `cmd` | `id`, `type`, `args` | a command (below) |
| `refused` | `reason`; for 4426 also `code`, `proto`, `minProto` | just before a refusal's close; `reason` is the close's reason too |
| `revoked` | | unpaired from the Remote Control page, just before close 4401 "revoked" |

## Commands

- `cmd` ids are integers, counted from 1 per connection. The answer is one `result` with the same id, after any
  number of `chunk`s.
- The hub waits 30 s by default; `POST /api/browsers/[id]/command`'s `timeoutMs` takes 1 to 180 s (clamped). Each
  `chunk` gives the command its whole timeout again. A command times out with "the browser didn't answer "<type>"
  within N s"; a disconnect fails it with "the browser disconnected".
- `args.by` on any command is who acts (the overlay shows it): "Spiridush" from the page, the terminal's name from
  `scripts/browsers-mcp.mjs`, `x-spiridush-by` on the Ollama routes.
- Errors are sentences for people, passed through unchanged: "… is switched off on this computer (its settings)",
  "paused on this computer: …", "unknown command X".
- The extension's commands are listed at the top of `extension/background.js`.

The app's commands (`actions.rs`; `models.rs` for `ollama`). "Needs" is the switch in the app's Settings
(`allow.*`) without which it answers "… is switched off on this computer"; while paused only `info` and
`displays` answer. Sent by P (the Remote Control page, `desktop-control.tsx`), M (`browsers-mcp.mjs`'s `desktop_*`
tools), G (the Ollama route, the models route and the gateway).

| command | args | needs | answers | from |
|---|---|---|---|---|
| `info` | | | `{info, displays, allow, paused, permissions}` | (none: the state says it) |
| `displays` | | | `[{id, name, x, y, width, height, scale, primary}]` (logical points) | (none) |
| `screenshot` | `display?`, `maxWidth?` (200 to 4000, 1600), `quality?` (10 to 95, 70) | screen | `{dataUrl` (JPEG), `display, width, height` (points), `imageWidth, imageHeight}` | P M |
| `click`, `move` | `x, y, display?` or `ref`; `button?` left, right, middle; `count?` 1 to 3 | input | `{at: [x, y]}` | P M |
| `drag` | `x, y, toX, toY, display?` | input | `{from, to}` | M |
| `scroll` | `dy?` (3), `dx?` (notches), `x?, y?, display?` | input | `{scrolled: [dx, dy]}` | P M |
| `type` | `text` | input | `{typed}` (characters) | P M |
| `key` | `key`: "enter", "cmd+c", several separated by spaces | input | `{pressed}` | P M |
| `open` | `target`: an app's name, a path or a URL | input | `{opened}` | P M |
| `focus` | `app` | input | `{focused}` | M |
| `clipboard_get`, `clipboard_set` | —, `text` | input | `{text}`, `{set: true}` | P M |
| `ui_tree` | | screen | `{app, window, count, elements}` (a line per element, refs `e1`…; not on Linux) | P M |
| `apps` | | screen | the OS's list as JSON, or `{text}` | P M |
| `run` | `command`, `cwd?`, `timeoutMs?` (1 to 170 s, 60) | shell | `{code, stdout, stderr}` (100,000 bytes each) | P M |
| `ls` | `path` (`~` the home folder) | files | `{path, items: [{name, dir, size}]}` (1,000 at most) | P M |
| `read` | `path`, `max?` (bytes, 1 MB, up to 20 MB) | files | `{path, size, text` or `base64, truncated}` | P M |
| `write` | `path`, `text` or `base64`, `append?` | files | `{path, written}` | P M |
| `ollama` | `method`, `path`, `body?` | models | `chunk`s, then `{status, bytes}` (below) | G |

Coordinates are a display's logical points from its top-left corner; browsers-mcp converts a screenshot's pixels to
points. `ref` is an element of the last `ui_tree`.

## The app's state

`{t: "state", state}` (`report_state` in bridge.rs; `DesktopState` in `src/lib/browsers/db.ts`):

```
{ displays: [{id, name, x, y, width, height, scale, primary}]   (empty unless allow.screen)
  os, hostname, user, paused, version,
  allow: {screen, input, shell, files, models},
  permissions: {screen, accessibility}                          (macOS's; true elsewhere)
  models: {url, list: [{name, size, family, parameters}]} | {url, error} | null   (null unless allow.models)
  runs }                                                        (model calls under way)
```

Sent after `paired` and `welcome`, every 60 s, and at every change. The hub keeps it while the computer is
connected only.

## Local models: `ollama` and its chunks

- `{type: "ollama", args: {method, path, body?, by}}`: the app relays only the calls of models.rs's `allowed`
  (GET and HEAD `/`; GET `/api/tags`, `/api/ps`, `/api/version`, `/v1/models`; POST `/api/show`, `/api/chat`,
  `/api/generate`, `/api/embed`, `/api/embeddings`, `/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`),
  to the one address in its Settings (`http://127.0.0.1:11434` by default). Refused while paused or without
  `allow.models`.
- The answer: `{t: "chunk", id, head: {status, contentType}}`, then `{t: "chunk", id, data}` as the body comes (whole
  UTF-8 characters only; 32 MiB at most), then `{t: "result", id, ok: true, data: {status, bytes}}`. A refusal is a
  `result` with `ok: false` and no chunk.
- Callers wait 180 s past the last piece (`QUIET_MS`).
- HTTP: `GET|POST /api/browsers/[id]/ollama/[...path]` (the path Ollama's own; a refusal, or a computer not
  connected, is a 502 `{ok: false, error}`), and this box's gateway on 127.0.0.1:11434 (`server/ollama-gateway.mjs`,
  `OLLAMA_GATEWAY=host:port` or `off`), which relays to the computer marked `serves_ollama` when it is connected and
  shares its models, else the only connected computer sharing them, else a 503 saying why; its answers carry
  `x-spiridush-computer`.

## Close codes

What the hub closes with, and what each client does:

| code | when | Spiridush Desktop | the extension |
|---|---|---|---|
| 4401 | a pairing that can't work. During a claim: the code was wrong or expired. After a hello: the token is unknown or revoked, or the pairing was unpaired (the client's `unpair`; the page's `revoked`). Also: no claim or hello within 10 s | forgets its token (it had none during a claim) and waits for a new pairing | after a hello forgets its token, during a claim keeps nothing; stops |
| 4409 | a newer connection with the same pairing | waits 5 minutes (or Reconnect), then tries again | no retry of its own; its 30 s keep-alive alarm connects again while it has no socket |
| 4429 | 10 wrong codes from the address in 10 minutes | the pairing fails with the reason; nothing to retry | the same |
| 4426 | the client's `proto` is below the hub's `minProto` | 0.3.1 and later: keeps its token, says "This server needs a newer Spiridush Desktop" with the download address, tries again only after 6 hours or Reconnect. Before 0.3.1: keeps its token and retries with its backoff (up to 30 s), the reason shown as its error | 0.2.2 and later: keeps its token, shows the reason, stops until reloaded, paired again or Reconnect. Before: retries with its backoff (up to 30 s), token kept |
| 1011 | the database couldn't check the pairing, or the hub failed on a frame | retries, backoff 1 s doubling to 30 s | the same |
| other, or none (1006) | the network, a proxy, the admin restarting | retries, backoff 1 s doubling to 30 s | the same |

**The rule**: 4401 only for a pairing that can never work again; it makes both clients forget their token, so
anything a client can recover from (a hub error, an update to install) must use another code.

## Versions: `proto` and `minProto`

- A client sends `proto: <integer>` in its `claim` and `hello`. Absent, or not an integer from 1 to 999, it is 1:
  every app before 0.3.1 and every extension before 0.2.2 sends none, and speaks protocol 1.
- The hub speaks `PROTO` and serves clients from `MIN_PROTO` up (`proto-core.mjs`). Today both are 1, so nobody is
  refused. It answers both in `paired` and `welcome` (`proto`, `minProto`), keeps the client's `proto` per
  connection (`Browser.proto`) and in `browser_links.info.proto`, and `GET /api/browsers` gives `protocol: {proto,
  minProto}` beside each pairing's `proto`.
- A client below `minProto` is refused with 4426 (as HTTP's 426 Upgrade Required) and a reason saying to update,
  never 4401. Its pairing stays: updated, it says hello with the same token and is welcomed.
- The Remote Control page shows each pairing's version and protocol, and on one below the minimum "Update Spiridush
  Desktop" (or the extension) with the downloads; browsers-mcp's `browsers_list` says it is refused and why.
- `REMOTE_CONTROL_TEST_MIN_PROTO=<n>` raises (or lowers) the minimum on an instance not in production, for tests;
  in production it is ignored.

## HTTP routes

Auth: the session cookie, or `x-api-key: $BROWSERS_API_KEY` (proxy.ts, for agents). The `ext/` routes instead take
the pairing token as `Authorization: Bearer <token>` (`src/lib/browsers/ext.ts`; `BROWSER_EXT_PREFIX` in
proxy-rules.ts lets them past the session and Origin checks).

- `GET /api/browsers`: every pairing not revoked, connected ones first, with its live tabs or state, `proto`,
  `ollamaGateway` and `protocol`.
- `POST /api/browsers/pair-code` → `{code, expiresAt}`.
- `GET /api/browsers/[id]` (the live summary; 404 when not connected), `PATCH` `{name?, servesOllama?}`, `DELETE`
  (revokes: the socket gets `revoked` and 4401).
- `POST /api/browsers/[id]/command` `{type (40 characters), args?, timeoutMs? (up to 180000)}` → `{ok: true, data}`
  or `{ok: false, error}` (200 either way: the client was reached; 503 without the hub).
- `GET /api/browsers/[id]/events?after=<seq>&wait=<s>`: the ring's events after `seq` (500 kept per pairing, in
  memory), waiting up to 60 s for one. The hub adds `connected` `{ip}`, `disconnected`, `unpaired` and `outdated`
  `{proto, minProto, version}`; the extension sends the rest.
- `GET|POST /api/browsers/[id]/ollama/[...path]`: above.
- `GET /api/browsers/[id]/models[?fresh=1]`: the computer's models whichever API its server speaks (`/api/tags`, else
  `/v1/models`, relayed with `ollama`) → `{state, dialect: "ollama" | "openai" | null, models, url?, tried, error?,
  checkedAt}`, 200 for every state (`src/lib/browsers/local-models-core.ts`; kept 30 s for the same state).
- `GET /api/browsers/extension`: the extension as a zip, its `config.js` pointing at this admin.
- The clients' own, with the token: `GET ext/terminals`, `GET ext/screen?terminal=`, `POST ext/talk {text, terminal?,
  project?, name?, page?, computer?}` (the app's chat sends `computer: true`), `POST ext/key {terminal, key}`. The
  app's chat window may call only these four (`ext_api` in its lib.rs).

## Data

`browser_links` (schema.ts): `id`, `name`, `kind` (migration 0022), `token_hash`, `created_by` (who made the code:
an email, "admin" for the shared login, "agent"), `info` (jsonb: the last claim's or hello's, with `proto`),
`created_at`, `last_seen_at`, `revoked_at`, `serves_ollama` (0036). The protocol needs no column of its own.

## Never change, on the app's side

The bundle identifier `ai.teleporthq.spiridus.desktop` (its config dir holds the token; macOS's permissions are
given to it), the crate and deb name `spiridus-desktop`, the `desktop-latest` release's file names (the page links to
them: `DESKTOP_RELEASE` in browsers-panel.tsx).

## Changing it

1. **The hub first.** Change `server/browser-bridge.mjs` (and this file) in genie-local, deploy it, then change the
   clients. The hub must go on serving every client already installed: apps of any age are out there.
2. **Additive by default.** A new command, an optional argument, a new frame or field: no version change. An old
   app answers a new command "unknown command X"; new frames and fields are ignored by old clients. Give a new
   argument a default that does what the old behaviour did.
3. **`PROTO` goes up only for a change an older client would misread**: a frame, field, command or argument renamed,
   removed or given another meaning. Then the hub speaks both for a while, choosing by the connection's `proto`.
4. **`MIN_PROTO` goes up only when the hub stops speaking an old protocol**, and that cuts off every client below
   it (4426: they keep their pairing and say to update). It is the owner's decision, made once the newer clients have
   been out for a while and the Remote Control page shows no pairing still on the old one.
5. Never a new meaning for 4401, and never 4401 for something a client can recover from.

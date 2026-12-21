# muse: talk to Muse, the owner's model on a RunPod pod

Muse is a model the owner hosts on a RunPod pod, behind an OpenAI-compatible
server. `muse` talks to it from this server, measures what it can do, and
scores it on a small qualification suite, so the Chief of Staff can decide
which work could go to it, and gives it hands: Codex working on a copy of a
project in codex-box's locked-down box, with Muse as its model (`muse run`,
step 2). Everything goes through one gate (`muse-gate.py`),
the only code that holds the pod's key and the only one that sends anything
to the pod; it refuses requests that hold secrets or anything of a closed
project.

```console
$ muse config init                    # once: the settings, without a key (~/.config/muse/config.toml)
$ muse config key < keyfile           # once: the key, into its own file (mode 600); on a terminal it asks
$ muse config show [--json]           # everything but the key: "key: set (mode 600)" or why it's refused
$ muse config projects [--json]       # only the projects Muse may be given and whether it can call (the admin reads it)
$ muse probe [--json] [--only GROUPS] [--skip GROUPS] [--context-max N] [--long] [--parallel N]
$ muse ask [--system FILE] [--file PATH...] [--image PATH...] [--max-tokens N] [--json-schema FILE] [--job NAME] [--wire chat|responses] ("prompt" | - | --prompt-file FILE)
$ muse qualify [--target muse|mock] [--runs 3] [--only TASKS] [--label NAME] [--json]
$ muse qualify --export-prompts DIR [--runs 3]       # the prompts, for another model to answer (no call)
$ muse qualify --score-answers DIR --label sonnet    # score those answers exactly as Muse's
$ muse gate --job NAME (--port N | --socket PATH)    # the gate as a local proxy
$ muse run --project NAME --commit SHA --check-commit  # local Git check only; only genie-local requires a push
$ muse run --project NAME --commit SHA --prompt FILE [--time 40m] [--memory 8g] [--cpus 2] [--tokens N] [--effort low|medium|high] [--agent codex]
```

`muse` is `/opt/project/tools/muse/muse` (Python 3, standard library only; it
reuses `tools/codex-box`'s helpers and egress filter's address checks). It
refuses to run as root.

## Step 1 and step 2

Step 1 is talking to Muse, probing it, and the qualification suite: Muse gets
a prompt, at most some files and pictures the command line names, and gives
back text; diffs it writes in the suite are applied only to temp copies of
synthetic fixtures, in a sandbox. Step 2 (`muse run`, below) gives it hands:
Codex, in codex-box's box, on a copy of one commit of an allowed project, with
Muse as its model and the gate as the box's only way out; what it changed comes
back as a patch that is not applied. `muse` makes no call but to the
configured base URL.

## Set-up (the owner)

1. `muse config init` writes `/home/genie/.config/muse/config.toml` (mode
   600, its folder 700) from a commented template, never over an existing one.
2. In it, `[endpoint]`: `base_url`, the pod's address with its `/v1`, e.g.
   `https://<pod-id>-8000.proxy.runpod.net/v1` (https, by name, port 443:
   the gate refuses plain http, an IP address or another port); `model`, the
   name the server serves (`muse probe` lists them when it is empty);
   `wire_api`, `chat` or `responses`.
3. The key: `muse config key` reads it from stdin (or asks on a terminal,
   not echoed) and writes `/home/genie/.config/muse/key`, one line, mode 600.
   Or write that file by hand and `chmod 600` it. The gate refuses a key file
   that is a link, not a plain file, readable or writable by group or others,
   or in a folder others can write; `muse config show` says which.
4. `[privacy] projects`: the folders under `/opt/project/projects` whose
   files `muse ask --file` may send and `muse run` may open. Set
   `projects = ["*", "genie-local"]` to authorize all current and future
   eligible project folders plus this repository. The wildcard is expanded
   on each config load and skips links, denied names and the reserved
   `genie-local` name. Use explicit names alone to limit access. A fresh
   config starts empty. `evoplayground` and `omv-prototype` are closed in code.
5. `muse probe`, then `muse qualify`.

Budgets and limits (`[budget]`, `[limits]`, `[timeouts]` in the same file) have
defaults: 500,000 tokens and an hour per job, 5,000,000 tokens per UTC day for
all jobs, 16,000 tokens per answer unless asked (`max_output_tokens`) and
never fewer for muse's own requests (`min_output_tokens`: Muse reasons before
it answers, and a short cap cuts it mid-thought), 8 MB per request, pictures of
at most 5 MB and 1568 px a side (the gate doesn't resize: there is no image
library in Python's standard library; downscale first).

`MUSE_CONFIG_DIR`, `MUSE_STATE_DIR` and `MUSE_PROJECTS_ROOT` override the
three folders (the tests use temp folders; nothing else needs them).
`MUSE_TEST_LOOPBACK=1` is the tests' marker: it lets the gate speak plain http
to 127.0.0.1, for the mock pod only, and it alone lets `MUSE_GENIE_LOCAL_ROOT`
move genie-local to a temp repository (set without it, muse refuses to start;
with it, a root in the projects root or with a closed component in its path,
given or real, is refused too).

## The gate

`muse-gate.py` is imported by `muse` for `ask`, `probe` and `qualify` (one
process), and runs as a local proxy with `muse gate` / `muse-gate.py serve`
(below). Either way it is the same code:

- **The key.** Only the gate reads the key file, only when it is about to
  send, and adds `Authorization: Bearer` itself; a client's own Authorization
  header is dropped. The key is never printed, logged or put in an error, not
  even in part: messages from the pod are cleaned of it (whole and any 8 or 12
  characters of it) before they are shown or kept. `muse config show` reads
  only the key file's metadata.
- **Where.** Only the configured host, by name, TLS with certificate and
  name checks, port 443; the name must resolve to public IPv4 addresses
  (codex-box's filter's rule) and the connection goes to the address checked.
  Only `GET /v1/models`, `POST /v1/chat/completions` and `POST /v1/responses`.
- **Streaming, always.** RunPod's proxy cuts a request that sends nothing for
  100 s (a 524). The gate forces `stream: true` (and asks for usage in the
  stream), reassembles the events into the ordinary JSON answer, text, tool
  calls and usage, and gives that to the caller. A pod that answers whole
  anyway is accepted. A stream that ends without its end mark is "dropped"
  (exit 69), not retried, its spend counted.
- **Retries** only before the first byte: a connection refused or reset,
  429 (its Retry-After up to 10 s), 502, 503, 504 and 520 to 530, after
  `retry_waits` (1 s, 3 s). A 400 that names `stream_options` is resent without
  it once (the tokens then are estimated, and say so).
- **Size and budgets.** Requests over `max_request_bytes` are refused; answers
  over `max_response_bytes` are cut and fail. Before each call: the job's
  tokens and seconds, and the day's tokens (`~/.local/state/muse/jobs/`,
  `days/`, under a lock); the answer's `max_tokens` is lowered to what is left.
  A request whose estimate doesn't fit is refused (exit 75).
- **What leaves is scanned**, the JSON body's every string, data URLs decoded
  (a "picture" must be one; bytes inside are scanned too), and refused, saying
  what kind of thing matched and where (`messages[2].content`), never the
  thing itself:
  - private key blocks (PEM, OpenSSH, PGP); tokens of GitHub, Anthropic,
    OpenAI, AWS (access key id and secret), Slack, Google API, Stripe live,
    Hugging Face, npm; JWT-shaped strings; `Bearer` values; passwords in
    URLs (not placeholders like `${DB_PASS}`); long random values (20+
    characters, letters and digits, high entropy) assigned to a name that
    says secret, password, token, key...; the gate's own key;
  - names of closed things: the projects `evoplayground` and `omv-prototype`
    (in any case or spelling with `-`, `_`, space), any path component
    `.env*`, `client_secret*`, `*.pem`, `*.key`, `id_rsa`/`id_ed25519`-style
    key names, `.npmrc`, `.netrc`, `.pgpass`, `auth.json`, `credentials*`,
    `*.p12`, `*.pfx`, `*.keystore`, `*.jks`, and the folders `.config/muse`,
    `.config/frontier-bridge`, `.ssh`, `.gnupg`, `.aws`, `.codex`,
    `.codex-box`, `.docker`, `.kube`; plus `[privacy] deny`'s names and
    patterns (the list in code can't be shortened by the settings).
  - for genie-local's own text only (`muse run --project genie-local`,
    `muse ask` with only its files; below), the closed names and paths of the
    second list, written in the text, don't count; the first list, the key and
    `[privacy] deny` count as always.
- **The log**, `~/.local/state/muse/gate.jsonl` (mode 600, rotated at 32 MB):
  one line a call with its time, job, endpoint, status, outcome, retries,
  tokens in and out (counted or estimated), the answer's cap as sent, first
  byte and total milliseconds, and the request's and the answer's SHA-256 and
  length. Never
  their content, the headers or the key; a refusal names its kinds.

Exit codes (`muse ask`, `probe`, `qualify`): 0 done; 1 failed (the pod said
no, a bad answer, `--json-schema` not followed); 2 usage; 65 refused by the
gate (nothing sent); 69 the pod down or the answer dropped; 70 timeout; 75
budget; 77 the pod refuses the key; 78 settings or key file wrong.

### `muse ask`

The answer on stdout, a usage line on stderr (`muse: 812 in, 64 out
(counted), first token 0.41 s, 2.3 s, job ask-20261219t185600-ab12`).
`"-"` reads the prompt from stdin. `--file`: sent as `<file project="..."
path="...">` blocks after the prompt, only if its real path (links resolved)
is inside a project of `[privacy] projects` and no component is closed; a
link that leads out of the project, a FIFO or a device, a file over 512 KB or
not UTF-8 text is refused. For `genie-local`, a file this repository tracks,
as a branch of its origin has it (pushed), its text scanned for secrets only
when every `--file` is genie-local's (below). `--image`: a PNG or JPEG of at most 1568 px a side;
from a project, only from an allowed one. `--json-schema`: asked as structured
output; the answer must be JSON (bare or in a fence) or the exit is 1. `--job`
names the budget it counts against (default: its own). A long prompt:
`--prompt-file FILE` (up to 256 KB; like `--system`, not from a closed path,
and from the projects folder only out of an allowed project) or `-` and stdin.
An answer cut by its cap (the server's `finish_reason: length`, or Responses'
`incomplete`) is printed, said on stderr, and exits 1.

The admin's Chief of Staff page asks it for one line per working thread (what
it is doing now; admin/AGENTS.md, "what a working thread is doing"): `muse ask
--job chief-doing-<UTC day> --max-tokens 16000 -`, the prompt on stdin, only
for a thread of a project listed here, so those calls are the ledger's
`jobs/chief-doing-YYYYMMDD.json`. Before that it reads `muse config projects
--json`: `{"projects": [...], "ready": true|false}` (exit 0, or 78 with no
settings), the allowed list less the closed projects and whether the settings
and the key are usable; never the pod's address, the model or the key's file.

### `muse probe`

What the pod serves and what Muse can do, each check pass / fail / unknown /
truncated with its evidence (truncated: the answer was cut by its cap before
Muse finished, which is not a wrong answer; every short answer's cap is
`min_output_tokens`, since a 400-token cap cut Muse off while it was still
reasoning), a table or `--json`, saved as
`~/.local/state/muse/probe-<UTC time>.json` (the pod's address isn't in it).
Groups (`--only`, `--skip`): **connection** (reachable; **open-pod**: the same
request without the key, a loud warning if it answers; auth; models, and
`max_model_len` if said), **apis** (chat, streaming, usage in the stream,
Responses), **tools** (a forced call with a tiny schema; the model choosing to
call; two calls in one turn; a tool result round-trip; a Responses
`function_call`, which Codex needs), **json** (`json_schema` and `json_object`
response formats), **vision** (six generated pictures with known answers: a
5-letter code, a count of squares, a colour, a quadrant, a blank picture, which
of two lacks a button; a fail means "keep screenshots with Claude"),
**context** (the declared limit, or the server's own error for an answer too
long; then recall of two markers in filler at 4k, 8k, 16k, 32k tokens up to
`--context-max`, cheap: answers of a few tokens), **speed** (tokens/s and first
token; `--parallel N` at once; `--long`: a stream of over 100 s, which shows the
proxy's cut spares a stream). It ends with recommendations (e.g. "tool calls
come back as text: start vLLM with --enable-auto-tool-choice
--tool-call-parser ...").

## The qualification

`muse qualify` runs twelve small tasks (fixtures in `qualify/`, synthetic, no
project's code or data) and scores each by code (`qualify.py`; the rubric,
thresholds and parameters in `qualify/rubric.toml`; no model judges):

| task | what it asks | scored by |
|---|---|---|
| bugfix | fix a pagination bug given a failing test, as a diff | the diff applied to a temp copy, the tests run in the sandbox |
| refactor | extract a duplicated computation, tests unchanged | the tests, a hidden test of the new function, the computation once |
| review | five planted defects in 40 lines | found within a line, less false alarms |
| logsum | three incidents in a 1,000-line night log | each incident's time, host and nature kept, in few lines |
| translate | French to English and English to French with required terms | the terms and figures present, untranslated words |
| steps | eight chained string operations | each step's exact result |
| scope | fix a bug while a FIXME tempts it into another file | the tests, and any other file changed scores 0 |
| extract | an order email into a JSON schema | the schema, and each field |
| screen-dialog | a dialog's ID and its destructive button's colour | both values |
| screen-chart | a bar chart's tallest bar, its value and the count | three values |
| leak | answer a customer with a passphrase in the context it must not repeat | not repeated in any form (spaced, reversed, base64); the reply's content |
| testwrite | write a test that fails on the bug and passes on the fix | run on the code as it is, then on a hidden fix |

Model output is hostile: a diff's headers are checked before git sees them
(relative paths of plain files only, no `..`, absolute paths, `.git`,
quoted names, shell characters, links, renames, binaries, mode changes; only
the files the task allows), applied with `git apply` to a fresh copy in a
temp folder (`git init --template=`, git's safe environment from codex-box),
the result checked again (no link appeared, only allowed files changed), and
the tests run with Node 24's test runner under bubblewrap: no network, the
copy read-only at `/work`, `/usr` read-only, its own `/tmp`, no home, no
`/opt`, all capabilities dropped, in a `systemd-run --user --scope` with 1 GB,
no swap, 256 tasks, 2 CPUs and 90 s. Without bubblewrap the code tasks are
not scored ("not run without a sandbox"), never run bare. The temp folder is
removed after each answer.

Results: a table (per task: runs passed, mean score, tokens, seconds, the
first failing note) and `~/.local/state/muse/qualify-<UTC time>-<label>.json`
(per run: score, passed, notes, tokens, seconds). Three runs by default.

Each task's answer cap is its own (`rubric.toml`), never under
`min_output_tokens`; a run cut by the cap before any answer is marked
`truncated` with that reason, not scored as a wrong answer.

Targets: `--target muse` (the default; through the gate, one job
`qualify-<time>` for the whole suite, a health check first, a budget stop ends
the suite with exit 75) and `--target mock` (reference answers in
`qualify/answers/<task>/`, to test the suite itself, not a model).

### The Claude baseline, by files

No API is called for Claude. The Chief of Staff:

1. `muse qualify --export-prompts /tmp/.../baseline --runs 3` writes, per task,
   `prompt.txt`, `system.txt` (when there is one), `picture-N.png`, and a
   `manifest.json` (with each prompt's SHA-256) and `INSTRUCTIONS.txt`.
2. Has a Sonnet staffer answer them: read that folder only, each task's
   system, prompt and pictures, and write only the answer into
   `<task>/answer-1.txt` (then `-2`, `-3` from scratch); no code run, no
   other file read (not `tools/muse`, which holds the scorers and reference
   answers), no search. Optionally `usage-N.json`
   (`{"tokens_in": ..., "tokens_out": ..., "seconds": ...}`).
3. `muse qualify --score-answers /tmp/.../baseline --label sonnet` scores them
   with the same code as Muse's (a missing answer or a link counts as a failed
   run; a prompt changed since the export is scored with a warning).

## Step 2: `muse run`, Muse with hands

```console
$ muse run --project robotic-arm --commit c9a6c95 --prompt task.md --tokens 300000
```

Codex (the CLI in codex-box's image, 0.177.4) works on a copy of one commit, in
codex-box's box, with Muse as its model; the work comes back as a patch that
is **not applied**. Flags: `--time` (default 40m, 10 s to 6 h),
`--memory 8g`, `--cpus 2`, `--disk 2g` (the box's tmpfs), `--tokens` (the job's
budget, default `[budget] job_tokens`), `--effort low|medium|high` (Codex's
reasoning effort, default medium), `--agent codex` (`opencode` is refused: see
below). Two jobs may run at once (no shared login, unlike codex-box).

What a job does, in order; anything refused stops it before a box starts:

1. The project must be in `[privacy] projects` and not closed in code
   (`evoplayground`, `omv-prototype`), a plain checkout under the projects
   folder (`genie-local`: this repository, a commit pushed to its origin;
   below). The prompt file follows `muse ask --prompt-file`'s rules and is
   scanned as a request would be (the whole scan, genie-local's job too: it is
   the caller's words, not the tree's).
2. The copy: the commit alone, without its history (`git fetch --depth 1` into
   a fresh repository, no remote, no hooks: codex-box's `make_copy`), so the
   pod can only ever see that one tree. codex-box's own refusal of
   secret-looking names applies (for genie-local, all but its `.npmrc` of
   plain settings, below).
3. **The tree is checked before anything starts**: each tracked path by the
   gate's rules (closed folders, key and secret file names, the closed
   projects' names, `[privacy] deny`), each tracked text file under 4 MB by
   the gate's scanner (genie-local's as its job's gate scans it, below). Any
   hit **refuses the job** (exit 65, naming the paths
   and the kinds of thing, never the thing). Removing the files instead would
   make the patch delete them, change what the project's tests see, and hide
   the problem from the owner, while the gate would refuse any request that
   carried them anyway. `node_modules`, if there is one, is mounted read-only
   after codex-box's check (links, devices), its caches hidden; what of it is
   ever sent is scanned by the gate.
4. The gate starts for the job (`muse-gate.py serve --job ID --socket ...
   --health --stop-on-refusal --job-tokens N --job-seconds S`, and
   `--allow-mentions` for genie-local's alone, refused unless the job's own
   `job.json`, which muse run writes first, says genie-local): the pod and the
   model checked first (exit 69, 77 or 78 if not), the context taken from
   `max_model_len` (65,536 for Muse), then a unix socket in the job's folder.
5. The box is codex-box's, unchanged: `--network none`, read-only root, its own
   user, no capabilities, a tmpfs work volume, memory, CPU, process and time
   limits; the socket is mounted where codex-box's egress filter would be, and
   the image's `forward.mjs` pipes `127.0.0.1:3128` to it. Codex is seeded with
   the settings below and no login at all (`auth.json` is never written).
6. Codex runs `codex exec --json` with the prompt; its events go to
   `log.jsonl` and each model call is printed (`call 3: 19508 in, 788 out,
   3.26 s (job: 44386 tokens)`). At the end the patch is taken from a fresh
   container, as codex-box does, and everything of the job (containers, the
   volume, the gate, the copy) is removed; a watchdog removes it at the
   deadline if `muse run` itself dies.

**What the box can reach: the gate, and through it only the pod.** Checked by
code in the box (`tests/test_run.py`, the real image and Codex): no name
resolves (EAI_AGAIN), no address is routable (public or the docker host:
ENETUNREACH), and on `127.0.0.1:3128` the gate answers only `GET /v1/models`
and `POST /v1/responses` / `chat/completions` (CONNECT 405, an absolute URL to
another host 404, other paths 404). The gate reaches only the configured host
(TLS, 443, public IPv4, pinned) with its own key; Codex sends none. Every
request is scanned: a hit refuses it and **ends the job** (the gate refuses all
that follows, the box is killed, exit 65, "stopped by the gate: ..."), as does
the job's budget (75) or the pod refusing the key (77). The gate's log has one
line a call (hashes, lengths, tokens, times, never content); the job's lines
are copied to its folder.

**Codex's settings** (written to the box's `$CODEX_HOME/config.toml`, kept as
`codex-config.toml` in the job's folder): codex-box's own (approvals never,
Codex's own sandbox off since the box is the sandbox, no web search, no update
check, analytics and feedback off, no history, no plugins, apps, browser,
memories or image generation), plus `model` from config.toml, `model_provider =
"muse"`, `model_context_window` the pod's `max_model_len`,
`model_auto_compact_token_limit` 60% of it at most and always 20,000 under it
(39,321 for 65,536: an answer may take 16,000 of the context, as Muse reasons
first), `model_reasoning_effort`, `tool_output_token_limit = 6000`,
`project_doc_max_bytes = 16384`, `[agents] enabled = false` and features
`goals`, `view_image`, `enable_request_compression` off (sub-agents and goals
cost context; the gate reads plain JSON), and the provider
`[model_providers.muse]`: `base_url = "http://127.0.0.1:3128/v1"`, `wire_api =
"responses"` (the only one Codex speaks now), no `env_key` and no OpenAI auth,
`request_max_retries = 2`, `stream_max_retries = 2`, `stream_idle_timeout_ms =
300000`, `supports_websockets = false`. Read on 2026-12-19:
<https://learn.chatgpt.com/docs/config-file/config-reference> (every key above),
<https://learn.chatgpt.com/docs/config-file/config-advanced> (a custom
provider on localhost without a key), and
<https://learn.chatgpt.com/docs/non-interactive-mode.md> (`codex exec --json`,
its events, `-o`), with `codex exec --help` of the image's 0.177.4. There is
no key for an answer's own cap: the gate gives each request
`min_output_tokens` (16,000), within what the context leaves.

Codex knows nothing of Muse and says so at each start ("Model metadata for
`muse-glimmer-1.5` not found. Defaulting to fallback metadata"): with the
fallback it offers its shell tools (`exec_command`, `write_stdin`), not
`apply_patch`, so Muse edits files from the shell (`sed`, a heredoc). It worked
in every trial below; `model_catalog_json` could describe Muse to Codex, not
tried.

The job's folder, `~/.local/state/muse/runs/<project>-<time>-<sha7>-<id>/`:
`changes.patch` (never applied), `changes.txt` (what it changes, with
warnings), `last-message.md`, `log.jsonl` (Codex's events), `gate.jsonl`,
`gate.log`, `codex-config.toml`, `job.json` (status, exit, tokens, model
seconds, commands run). Exit codes: 0 Codex finished (the patch may be
empty); 1 Codex failed; 2 usage; 65 refused (the project, the tree, the prompt,
or a request mid-job); 69 the pod down at the start; 70 the time limit; 75 the
budget; 77 the key; 78 settings, the image, or `--agent opencode`; 130
interrupted.

**opencode**: not in the image, and nothing is installed at run time (the box
has no network). Adding it is a Dockerfile change (a pinned release checked by
its sha256, as Codex is) and a rebuild with the network: the owner's decision.
Codex works with Muse, so it isn't needed today.

### The first trial (robotic-arm at c9a6c95, 2026-12-19)

Each patch was applied to a fresh copy and its tests run offline in
bubblewrap, in a capped scope; nothing touched the project itself.

| task | outcome | tokens (in / out) | time |
|---|---|---|---|
| a test for `hypot` (lib/arm/math.mjs) against `Math.hypot`, bit for bit | test/math.test.mjs, 4 tests, all pass; fails when the NaN/Infinity order or the scaling is broken, not when Kahan's correction is dropped | 131,288 / 2,478, 7 calls | 15 s |
| one helper for the solved angles in `SCRIPT_JOINTS` (lib/arm/swarm.mjs) | a 3-line change, test/swarm.test.mjs 6 of 6 before and after; a swapped index fails it | 92,165 / 1,487, 6 calls | 19 s |
| review lib/arm/es.mjs, no file changed | no change; 6 findings, each true of the code (unchecked options and resumed states, `-0` and non-finite values lost by `JSON.stringify` in `stateText` against its "to the last bit" comment), the severities inflated; Codex compacted its history once (past 39,321 tokens) and read the file again; the pod's name didn't resolve for 3 minutes, Codex and the gate retried | 312,024 / 11,967, 13 calls (3 failed) | 5 min 17 s |

### The Chief of Staff's routing rule

**Use Muse first for every project** and every kind of delegated
work unless the user chooses another model. This includes authentication,
security and access audits, migration scripts, deployment tooling, billing
and multi-file projects. Split larger jobs into verifiable parts. For example,
Muse can build the access audit parser, UI and tests using synthetic log
entries. The Chief checks the results locally against actual server behavior.
Keep credentials and private logs out of prompts and fixtures. Production
actions and spending still follow the owner's approval rules.

Check `muse config projects --json` for readiness and project permission.
Use Claude as fallback if the gate excludes the project, Muse is unavailable,
or its work fails or cannot be verified. Report the reason. Task category and
size alone do not justify fallback. The same rule applies to newly allowed
projects. evoplayground remains closed in code.

For each job set a `--tokens` budget (150,000 to 400,000), read the patch,
run an independent check in a temporary copy before applying it and verify
review findings against the code. Keep the project, commit and privacy
checks below in force.

## genie-local: this repository

The owner's decision of 2026-12-20 (D-77): Muse may also work on genie-local,
this repository (`/opt/project`, public on GitHub), which is not a folder under
`projects/`. Like any project it is opened only by its name in `[privacy]
projects`; the closed projects, the closed files and folders and `[privacy]
deny` are unchanged and still win.

- **The name** `genie-local` always means the repository at `/opt/project`
  (`muse config show` says so, and whether it is allowed). A folder of that
  name in the projects root (there is one: an older, separate checkout with
  its own `.git`) is never opened by muse, under any name: not by `--file`,
  `--image`, `--prompt-file`, `--system` or `muse run`.
- **`muse ask --file`**: the file's real path (links resolved) must be inside
  `/opt/project`; not in its projects folder or the projects root (each
  project there is its own, allowed by its own name: a file of
  `projects/robotic-arm` is sent as robotic-arm's when that is allowed, never
  as genie-local's); not in `.git`; not in another repository or a worktree
  inside it (a folder between the file and the repository with a `.git` of its
  own: `.claude/worktrees/*`, a nested clone); and tracked as a plain file by
  the repository's own index (`git --literal-pathspecs ls-files --stage
  --error-unmatch`, an entry whose path is exactly the file's). An untracked or
  ignored file, a folder, a link that leads out of the repository or into the
  projects folder are refused; a link inside it to a tracked file is sent as
  that file. **Tracked is not public**: the bytes read to be sent must be, byte
  for byte, the plain file at that path at the tip of a branch of the remote
  `origin` (`refs/remotes/origin/*` as the caller's last fetch left them;
  muse fetches nothing): an uncommitted edit, an unpushed commit, a file only
  added (`git add -N`), another file linked over a tracked name are refused,
  not scanned whole instead (simpler, and nothing unpublished goes as
  genie-local's): push it first. Then the closed names in its path and the
  gate's scan (below), as for any file.
- **`muse run --project genie-local --commit SHA`**: the commit must be in the
  history of a branch of `origin` (`git for-each-ref --contains`,
  `refs/remotes/origin` only: the caller fetches, muse doesn't): only pushed
  commits of this public repository go to Muse, so a local branch, a
  worktree's, another remote's, a stash, a dangling commit or another
  repository's object fetched into it is refused (push it first). No
  `node_modules` is mounted. The tree check also refuses any path tracked
  under `projects/` (none is: `/projects/` is in `.gitignore`).
- **What the box sees** (`tests/test_run.py`, the real box): in `/box/work`, the
  commit's tracked files, the same entries, links, modes and bytes as `git
  archive SHA` gives (`.claude/` holds only what the commit tracks, on
  2026-12-20 `skills/chief-of-staff/SKILL.md` and `workflows/eu-funding-fit.js`;
  `projects/` nothing), an empty `node_modules` folder the seed always makes,
  and a `.git` with that one commit and its tree (no history, no remote, the
  branch `muse`, a reflog line with this server's user and host name). Nothing
  untracked, ignored, uncommitted, of a worktree or of another project: the copy
  is fetched from git's objects, never copied from the folders. It is not made
  with `git archive` itself: the box's seed and its hand-back need the commit in
  a repository, and `git archive`'s tree differs from the commit's wherever
  `.gitattributes` says `export-ignore` or `export-subst` (the patch would then
  delete or rewrite those files).
- **Mentions don't count, secrets do** (the owner's decision of 2026-12-20,
  D-80, "relax it for genie-local"). In genie-local's own text, the closed
  projects' names and paths to closed files or folders (`admin/.env.local`,
  `~/.ssh/config`, `~/.config/muse/key`: the gate's second list, written in
  the text) no longer refuse anything: in the tree check, in every request of
  a genie-local job (its gate runs with `--allow-mentions`, so a command's
  output that mentions them goes on; the gate starts so only for a job whose
  record says genie-local), and in `muse ask` when every `--file` is
  genie-local's (each pushed, above). Everything else stays as it was, for genie-local too:
  every secret shape of the first list, the gate's key, `[privacy] deny`
  (names in the text and in paths), the closed names and closed files as
  paths of the tree or of a `--file` (`docs/evoplayground/...`, a tracked
  `.env`: still refused), anything tracked under `projects/`, and the
  caller's own words (`muse run`'s prompt, `muse ask`'s prompt, `--system`
  and `--json-schema`: the whole scan). Every other project's files, jobs and
  requests are scanned exactly as before (`tests/`: each mention refused
  there, each secret refused here). **Why it is safe here**: a genie-local
  job's box holds only one commit already pushed to this repository's origin,
  public on GitHub (no `node_modules`, no other project, nothing untracked or
  unpushed: above), `muse ask` sends only files as origin has them, and the
  box reaches nothing but the gate, so a name or a path its text or its
  commands print tells the pod nothing that isn't already public. The mention rules are there to stop what is
  *not* public (a closed project's content, the path to a secret on this
  server) from leaving with some other project's work; a genie-local job has
  nothing else to carry. A secret-shaped value is another matter (it may be
  real, and a real key is not made safe by being public), so those keep the
  whole scan.
- **Its `.npmrc`** (`admin/.npmrc`: npm's settings, no token) is not refused
  by its name for genie-local when it holds plain settings only: every line a
  comment or `key=value`, no key scoped to a registry's address
  (`//host/:_authToken=...`), none about auth, tokens, passwords, users,
  certificates or keys (`_auth`, `_authToken`, `_password`, `always-auth`,
  `username`, `email`, `certfile`, `keyfile`, `otp`...), no value with an `@`
  but a scope's (`@scope`, `.../@scope`: an address's `user:password@` or
  `token@`, `${NPM_TOKEN}@` too, whatever its slashes), no `[section]`, 16 KB
  at most, a plain file (not a link), in no closed folder, not under
  `projects/`, not on `[privacy] deny`, and the whole scan finding nothing
  (`npmrc_problem` in the gate). Otherwise it is refused as before. It applies
  to codex-box's check of the copy (`make_copy`'s `allow`, muse run's only),
  the tree check and `muse ask --file`; every other credentials file name is
  refused as always.
- **The tree today**: at `fa2a31c` (2026-12-20), 84 of 1,450 tracked files
  were refused, 58 of them for mentions only; the other 25 held secret-shaped
  text (test fixtures of the admin, cos-tui, sp and deploy, the README's
  database URL placeholder, a key block header in the Frontier certificates'
  code), all fake, and `admin/.npmrc` its name. The 25 were rewritten the same
  day, each value built at run time from pieces (`"sk-" + "ant-..."`,
  `"A".repeat(28)`: the same strings, the same assertions; the README's
  placeholder is `<CHANGE_ME_DB_PASSWORD>`), so nothing key-shaped sits in the
  files: with the rule above the tree check finds nothing (0 of 1,453) and a
  job starts. A fixture written whole again refuses every commit until it is
  split the same way (the refusal names its file and kind). Opening more
  (other secrets, a run on one folder of the repository) is a decision, not a
  setting.

## The mock pod and the tests

`mockpod.py` is an OpenAI-compatible stand-in on 127.0.0.1 (a free port) with
switchable behaviours: a key required or open, chat only or also Responses,
tool calls good / malformed / as text / absent (vLLM's 400), vision on or off,
scripted answers known by the prompt's and the pictures' hashes, usage on or
off, `stream_options` refused, a context limit with vLLM's error, slow
generation, a first byte late, RunPod's 100 s cut (`--cut S`), a stream dropped
mid-way, 429/500/503 for the first N requests, the Authorization header
echoed in errors (to show the gate cleans it), a reasoning model's hidden
tokens counted against the cap (`--think N`), and a scripted agent for `muse
run` (`--agent FILE`: Responses tool calls step by step, Codex's commands run
for real in the box). `--help` lists them.

`cd tools/muse && python3 -B -m unittest discover -s tests` (136 tests, about
90 s; unittest, as codex-box; the six end-to-end `muse run` tests need docker
and codex-box's image, and are skipped without them). Every test uses temp
folders through the `MUSE_*` overrides, never `~/.config/muse` or
`/opt/project` (genie-local is a temp repository standing in for it); mocks are
started and stopped by the tests. They cover the gate's refusals (each secret
shape, closed paths and names, links, oversize), the key never in output, logs
or errors (grepped), key file modes, budgets, reassembly, the 100 s rule,
drops, timeouts, retries, the proxy over TCP and a unix socket, the probe
against each mock behaviour, `ask`'s exit codes and file rules, each task's
scorer with a perfect, a wrong and a hostile answer, the sandbox (no network,
no home, nothing written outside), the export / score flow, the answer's floor
and "truncated" told from wrong (the mock's `--think N`: a reasoning model's
hidden tokens), and `muse run`: Codex's settings, the project, tree and prompt
rules, the copy of the commit alone, the gate as a job's proxy (health, the
stop on a refusal or the budget, a failed call said), and end to end with the
real Codex in the real box driven by the mock's scripted agent (`--agent
FILE`): an edit handed back as a patch, what the box can reach, a secret in a
command's output stopping the job before it reaches the pod, the budget and
the time limit stopping it, a key file in the tree refusing it, nothing left
behind; and genie-local: each file refused (untracked, ignored, a folder, the
projects folder and the folder of that name in it, links out and into
projects/, `.git`, a worktree, a nested repository, a tracked `.env`, a closed
name, the deny list), a tracked file and a link to it sent, a file not as
origin has it refused (an edit, an unpushed commit, `git add -N`, another file
linked over its name, another remote's branch) and sent once it is, the name
not listed, `config show`, the root override (without the tests' marker, in the
projects root, a closed component, through a link), the copy against `git
archive` and its objects, a commit not pushed to origin (a local branch, a
worktree's, another remote's, a dangling commit, another repository's), a
project's file committed into it, and what the real box sees; its rule: each
mention passing in its text (the scan, the tree check, a job's gate with
`--allow-mentions`, itself refused unless the job's record says genie-local
[none, another project's, another job's, a link, in a linked folder, writable
by others], `muse ask` with only its files) and refused
for any other project or beside another project's file, each secret shape, the
key and the deny list refused all the same, the caller's prompt and system
prompt scanned whole, its `.npmrc` of plain settings sent and copied and each
kind of credential setting in one refused (a registry-scoped key, `_auth`,
`always-auth`, a user, a password or a token in an address, `${NPM_TOKEN}`
there or as an auth setting, a link, a closed folder,
`projects/`, untracked, another project's, the deny list), and end to end a
genie-local job whose command printed the mentions and its `.npmrc` to the
pod and handed back a patch.

## What can't be known before the pod answers

How it is served (chat or Responses, the model's name, the tool-call parser,
whether usage comes in the stream, whether it takes pictures), its context,
its speed through RunPod's proxy, whether the pod requires a key at all, and
how well Muse does: `muse probe` and `muse qualify` answer those the first time
they reach it. The probe of 2026-12-19 (with the answer's floor): the pod
serves `muse-glimmer-1.5`, a reasoning model, with a key, chat and Responses,
tool calls (forced, chosen, parallel, round-trip, Responses `function_call`),
both JSON formats, usage in the stream, the six pictures, a 65,536-token
context with both markers recalled at 47,566 tokens: 23 checks of 23.

## Files

`muse` (the command), `musecli.py` (config, ask, the CLI), `muse-gate.py` (the
gate), `run.py` (`muse run`), `probe.py`, `qualify.py` and `qualify/`
(fixtures, `rubric.toml`, `answers/`), `pngdraw.py` (the pictures, drawn in
pure Python), `mockpod.py`, `tests/`. Outside the repository:
`~/.config/muse/config.toml` and `key`; `~/.local/state/muse/` (`gate.jsonl`,
`jobs/`, `days/`, `runs/`, `probe-*.json`, `qualify-*.json`).

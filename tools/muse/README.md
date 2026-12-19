# muse: talk to Muse, the owner's model on a RunPod pod

Muse is a model the owner hosts on a RunPod pod, behind an OpenAI-compatible
server. `muse` talks to it from this server, measures what it can do, and
scores it on a small qualification suite, so the Chief of Staff can decide
which work could go to it. Everything goes through one gate (`muse-gate.py`),
the only code that holds the pod's key and the only one that sends anything
to the pod; it refuses requests that hold secrets or anything of a closed
project.

```console
$ muse config init                    # once: the settings, without a key (~/.config/muse/config.toml)
$ muse config key < keyfile           # once: the key, into its own file (mode 600); on a terminal it asks
$ muse config show [--json]           # everything but the key: "key: set (mode 600)" or why it's refused
$ muse probe [--json] [--only GROUPS] [--skip GROUPS] [--context-max N] [--long] [--parallel N]
$ muse ask [--system FILE] [--file PATH...] [--image PATH...] [--max-tokens N] [--json-schema FILE] [--job NAME] [--wire chat|responses] "prompt"
$ muse qualify [--target muse|mock] [--runs 3] [--only TASKS] [--label NAME] [--json]
$ muse qualify --export-prompts DIR [--runs 3]       # the prompts, for another model to answer (no call)
$ muse qualify --score-answers DIR --label sonnet    # score those answers exactly as Muse's
$ muse gate --job NAME (--port N | --socket PATH)    # the gate as a local proxy (for step 2)
```

`muse` is `/opt/project/tools/muse/muse` (Python 3, standard library only; it
reuses `tools/codex-box`'s helpers and egress filter's address checks). It
refuses to run as root.

## Step 1, and what it is not

Step 1 is talking to Muse, probing it, and the qualification suite. Muse has
no hands: it gets a prompt, at most some files and pictures the command line
names, and gives back text. It runs nothing, reads nothing, writes nothing;
diffs it writes in the suite are applied only to temp copies of synthetic
fixtures, in a sandbox. No job is given to it yet. Until the owner provides
the pod's address and key, nothing is sent anywhere: `muse` makes no call but
to the configured base URL.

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
   files `muse ask --file` may send, each the owner's decision. Empty at
   first: no project file can be sent.
5. `muse probe`, then `muse qualify`.

Budgets and limits (`[budget]`, `[limits]`, `[timeouts]` in the same file) have
defaults: 500,000 tokens and an hour per job, 5,000,000 tokens per UTC day for
all jobs, 4,096 tokens per answer unless asked, 8 MB per request, pictures of
at most 5 MB and 1568 px a side (the gate doesn't resize: there is no image
library in Python's standard library; downscale first).

`MUSE_CONFIG_DIR`, `MUSE_STATE_DIR` and `MUSE_PROJECTS_ROOT` override the three
folders (the tests use temp folders; nothing else needs them).
`MUSE_TEST_LOOPBACK=1` lets the gate speak plain http to 127.0.0.1, for the
mock pod only.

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
- **The log**, `~/.local/state/muse/gate.jsonl` (mode 600, rotated at 32 MB):
  one line a call with its time, job, endpoint, status, outcome, retries,
  tokens in and out (counted or estimated), first byte and total
  milliseconds, and the request's and the answer's SHA-256 and length. Never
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
not UTF-8 text is refused. `--image`: a PNG or JPEG of at most 1568 px a side;
from a project, only from an allowed one. `--json-schema`: asked as structured
output; the answer must be JSON (bare or in a fence) or the exit is 1. `--job`
names the budget it counts against (default: its own).

### `muse probe`

What the pod serves and what Muse can do, each check pass / fail / unknown
with its evidence, a table or `--json`, saved as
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

## Step 2 (not built)

Muse as a staffer: Codex (or another agent) in a codex-box style box whose only
way out is `muse gate --job NAME --socket PATH` on a unix socket mounted into
the box, the model's base URL pointing at it. The gate already serves that:
`GET /v1/models`, `POST /v1/chat/completions` and `/v1/responses`, streaming
passed through (re-framed as chunked SSE), the client's Authorization ignored
and the key added, the same scans, budgets and log, 8 requests at once,
CONNECT and other paths refused (405, 404), a refusal as a 403 with an OpenAI
style error (`refused_by_gate`), budget 429, timeout 504, the pod 502.
What step 2 adds: the box, the launcher, which projects and jobs, and the
Chief of Staff's review of what comes back.

## The mock pod and the tests

`mockpod.py` is an OpenAI-compatible stand-in on 127.0.0.1 (a free port) with
switchable behaviours: a key required or open, chat only or also Responses,
tool calls good / malformed / as text / absent (vLLM's 400), vision on or off,
scripted answers known by the prompt's and the pictures' hashes, usage on or
off, `stream_options` refused, a context limit with vLLM's error, slow
generation, a first byte late, RunPod's 100 s cut (`--cut S`), a stream dropped
mid-way, 429/500/503 for the first N requests, and the Authorization header
echoed in errors (to show the gate cleans it). `--help` lists them.

`cd tools/muse && python3 -B -m unittest discover -s tests` (91 tests, about
35 s; unittest, as codex-box). Every test uses temp folders through the
`MUSE_*` overrides, never `~/.config/muse`; mocks are started and stopped by
the tests. They cover the gate's refusals (each secret shape, closed paths and
names, links, oversize), the key never in output, logs or errors (grepped),
key file modes, budgets, reassembly, the 100 s rule, drops, timeouts, retries,
the proxy over TCP and a unix socket, the probe against each mock behaviour,
`ask`'s exit codes and file rules, each task's scorer with a perfect, a wrong
and a hostile answer, the sandbox (no network, no home, nothing written
outside), and the export / score flow.

## What can't be known before the pod answers

How it is served (chat or Responses, the model's name, the tool-call parser,
whether usage comes in the stream, whether it takes pictures), its context,
its speed through RunPod's proxy, whether the pod requires a key at all, and
how well Muse does: `muse probe` and `muse qualify` answer those the first time
they reach it.

## Files

`muse` (the command), `musecli.py` (config, ask, the CLI), `muse-gate.py` (the
gate), `probe.py`, `qualify.py` and `qualify/` (fixtures, `rubric.toml`,
`answers/`), `pngdraw.py` (the pictures, drawn in pure Python), `mockpod.py`,
`tests/`. Outside the repository: `~/.config/muse/config.toml` and `key`;
`~/.local/state/muse/` (`gate.jsonl`, `jobs/`, `days/`, `probe-*.json`,
`qualify-*.json`).

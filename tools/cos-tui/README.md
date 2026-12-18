# cos-tui

A terminal for talking to the chief of staff (the long-running Claude Code session in tmux that delegates to agents),
built on [tui](https://github.com/vercel-labs/tui) 0.5.2. An experiment: nothing else depends on it.

- **The Spiridush wisp at the top left**, showing how the chief of staff is: calm at rest, flickering in the accent
  colour while it works, amber and looking down when something waits for you, red and looking about when it is lost
  (no terminal, no Claude in it, the admin unreachable) or stuck (at work, nothing new for 20 minutes). Larger in an
  empty conversation. `src/wisp.ts` is copied from `tools/sp/src/wisp.ts` (b87d8bf) so this app runs on its own, with
  a fifth mood (attentive); keep the two in step.
- **The conversation in the middle**, as a reading column, in the order things happened (a message typed while it
  worked at its own time, each message once): your messages in a raised block, its replies as Markdown (tables,
  lists, code), its tool calls folded to one line (`▸ 4 steps · Agent ×3 · Read`, `t` unfolds), the team's comings
  and goings between them. What neither of you said is a note of one line, never "you": an agent handing back its
  report (`✓ sp: clearer focus  handed back its report ▸`, `o` or a click opens the report), a background task's
  end, another session's message, a compaction, a command you ran in its terminal. The harness's wrappers and
  boilerplate (`<agent-message>`, task notifications, system reminders, image-size notes) are never shown.
  Searchable (`/`).
- **The team on the right**, alive: who started whom as a tree, what each is doing now, for how long, which went
  quiet; then what finished, with the first line of its report. Pick one for its story, brief and report. An agent
  is named by the description the chief of staff gave it ("sp: clearer focus, nicer box stats", from its Agent call;
  kept between runs), else a few words from its brief. One that handed back its report is finished, whatever its
  transcript's last line; one silent for 3 hours mid-task is "stopped", not at work.
- **What waits for you**, pinned above the composer in amber, always: the questions it asked, numbered, oldest first;
  `alt+1` starts your answer, `x` (with Tab on them) dismisses one. Kept are the items of a "Waiting for you" or "What
  I need from you" list, a question that ends its message, and one on a line, in a paragraph or an item of its own:
  listed through any number of later messages (also while it works, and once that message is out of the
  transcript's window) until you answer it here (`About “…”:`, sent from here or seen in its transcript) or dismiss
  it. A question asked in passing, inside a paragraph, goes when you next write. The same question asked again is
  listed once, in its latest words (unless they only shorten it) and its first place: the same words, the same but
  for a lead-in ("Still open: where…?"), or a rewording that only adds to it or changes small words; a name or a
  number that differs makes it another question. Asked again in a message begun after your answer, it is back;
  dismissed, it stays gone in any of its wordings. As many are shown as a third of the column holds (a quarter on a
  phone), the rest counted ("+3 more"); short of rows "working" gives way first, then the questions down to one row,
  which they keep at any size, also over a phone's Team tab. A permission prompt in its terminal is shown whole (short
  of rows, its heading and where to answer it), and sending pauses until it's answered there. The window's title and
  a bell say so too.
- Tickets in progress (`enter` on one starts a message about it), and the box: CPU (its last 90 minutes from the stats
  history, `.stats-history/history.jsonl`, so the graph is whole from the start), memory and disk, a row each, with
  what is left in words ("17.8 GB free"); quiet below 75 %, yellow from 75 %, red from 90 %.
- **Times in your time zone**, not the server's: the clock, each message's time, "Today" / "Yesterday" / the date.
  The zone is the first of `--tz <zone>`, `COS_TUI_TZ`, the browser's (in an admin terminal: the admin sets it on the
  terminal's tmux session as `@spiridus-tz`, read again every 15 s, so the last browser to attach wins), `TZ` or
  `LC_TZ` from an SSH client (`ssh -o SendEnv=LC_TZ`, the server's sshd accepting `LC_*`), else the server's own,
  which the clock then names ("21:06 UTC"). The rules are sp's (`tools/sp/src/tz.ts`).

Wide (≥150 columns) has a time gutter and the box; 84 to 149 columns drop the gutter (and the box, under about 31 rows: it goes to the top bar); under
84 (a phone) it is one column with tabs: Chat, Team, Asks. Under 20 rows there is no wisp.

## Run

```sh
cd /opt/project/tools/cos-tui
npm install --ignore-scripts        # once: tui, typescript, @types/node
./bin/cos-tui                       # the demo: made-up data, time passing; nothing leaves the terminal
./bin/cos-tui --live                # the real chief of staff, through the admin
./bin/cos-tui --live --read-only    # the real one, but nothing typed here is sent: no POST leaves this process
./bin/cos-tui --fixture working     # the live screens on made-up admin answers (working, idle, waiting, prompt,
                                    # lost, empty); nothing is sent
./bin/cos-tui --help
```

Options: `--theme auto|dark|light` (auto follows the terminal's background), `--reduced-motion` (the wisp stands
still too), `--no-mouse` (plain drag selects text), `--no-bell`, `--no-state`, `--terminal <name>`, `--admin <url>`,
`--tz <zone>`.
`--send-tmux <socket>:<pane>` runs the demo but sends into a pane of `tmux -L <socket>` (tests; the default tmux
server is refused). `COS_TUI_DEMO_PROMPT_AT=<s>` sets when the demo stops on a permission prompt (95 s; -1 never).

It remembers what you sent (for ↑), the look you chose, the questions you dismissed, the questions the live chief of
staff asked (until answered or dismissed; one list per terminal followed, never the demo's or a fixture's) and the
names the chief of staff gave its agents in `~/.local/state/cos-tui/state.json` (0600). A message that looks like it
holds a credential is never written there.

**Leaving.** What you type goes straight into the chief of staff's Claude Code terminal. So `:q`, `q`, `:quit`, `quit`
or `exit` alone in the composer is not sent: it asks "Close cos-tui?" (`enter` closes, `s` sends it after all, `esc`
keeps editing). A slash command that would end, wipe or swap its session (`/exit`, `/quit`, `/clear`, `/reset`,
`/new`, `/compact`, `/resume`, `/rewind`, `/logout`, `/login`) asks first, and `enter` doesn't send it (`y` does;
for `/exit` and `/quit`, `enter` closes this app instead). Other slash commands go as typed. Outside the composer `q`
closes it, as does `ctrl+c` twice; on leaving it says how to start it again.

## Keys

| | |
|---|---|
| `enter` | send (in the composer; nothing leaves before this) |
| `alt+enter`, `ctrl+j`, or `\` then `enter` | new line. `shift+enter` too, but only in a terminal that tells it from `enter` (the kitty keyboard protocol: kitty, Ghostty, WezTerm, iTerm2 with CSI u); in the admin's xterm.js it is `enter` and sends |
| `↑` / `↓` at the composer's edges | what you sent before |
| `tab` / `shift+tab` | composer → questions → conversation → team → tickets, round again; a part with nothing in it is passed over. The part with the keyboard is named at the bottom left, its heading is a chip, its pick marked `▶` (a mark, not only a colour); the composer looks unfocused when it is |
| `esc` | back out: a story, the search, the composer |
| `alt+1…9` (anywhere), `1…9` (outside the composer) | answer that question: the composer starts with `About “…”: ` |
| `x` (Tab to the questions, `↑↓` to pick) | dismiss that question: no longer listed here, in any wording; the chief of staff isn't told |
| `ctrl+k` | commands: answer, dismiss, open an agent, search, theme, motion, mouse |
| `/`, `n`, `N` | search the conversation |
| `pgup` `pgdn`, `↑↓ j k`, `g` `G` | scroll |
| `o` | in the conversation: open or close the marked note (the lowest one in sight with a report) |
| `t` / `e` / `f` | tool steps / the team's events / every finished agent, not only the latest |
| `y` | copy the last reply (OSC 52) |
| `L` / `m` / `M` | theme / motion / mouse |
| `?` or `F1` | keys |
| `ctrl+c` | clear the draft, again to close; `q` closes outside the composer (the chief of staff goes on) |

Mouse: the wheel scrolls the part under it; a click on an agent opens its story, on a question starts its answer,
on a tab switches to it, on `▸ N steps` unfolds them, on a note opens it, on a ticket starts a message about it.
Shift-drag selects text (or `M` to leave the mouse alone).

## Live: what it reads, and what it can't do yet

It uses only what the admin offers, signed in as local scripts are (`scripts/boards-mcp.mjs`): `ADMIN_USER` and
`ADMIN_PASSWORD` from the environment or `admin/.env.local`, the session cookie kept in memory. It reads no file of
Claude's.

| | from | state |
|---|---|---|
| its terminal, state, a choice on screen | `GET /api/terminals`, `GET /api/terminals/<name>` (only while it shows a choice) | works |
| the team, who started whom, stories | `GET /api/claude/team?terminal=<name>&strict=1`, `…&session=&agent=&story=1` | works |
| tickets | `GET /api/widgets/tickets` | works |
| memory, CPU, disk | `/proc`, `statfs("/")` here; the CPU's last minutes from `.stats-history/history.jsonl` (its last 64 KB, once a minute) | works |
| the conversation | `GET /api/claude/sessions/transcript?project=&id=` (the session's id from the team route) | works, heavily: see 1 |
| sending | `POST /api/terminals/<name>` `{text}` then `{key: "Enter"}` | one line only: see 2 |
| answering a permission prompt | | not offered: see 3 |

1. **The conversation** comes as the whole transcript's last 3 MB on every read (every 1.5 to 15 s), with tool
   results and thinking this app throws away, unredacted (this app redacts what it shows). Wanted:
   `GET /api/claude/chief/conversation?after=<uuid>&limit=<n>` answering only the new messages: the owner's text,
   the assistant's text, and each tool call as its name and one line; redacted on the server.
2. **Sending** types the text as keys, so a line break would submit half a message: line breaks go as spaces, and
   the composer says so. The route doesn't refuse a terminal waiting on a choice; this app checks first, and again
   from the route's answer before pressing Enter, but a choice can still come up between the two. Wanted:
   `POST /api/terminals/<name>/say {text}` that refuses on `claude-input` itself, puts the text in as one bracketed
   paste (`tmux load-buffer` + `paste-buffer -p`: line breaks kept, nothing read as a key), looks at the screen again
   and only then presses Enter, answering `{sent: true}` or why not. `src/sources/tmux.ts` does exactly this against
   a tmux server of its own; `src/sources/send.test.ts` checks it.
3. **A permission prompt or a question with options** is shown (its lines, from the screen) and pauses sending; it is
   answered in its terminal. To answer from here safely the admin would need
   `POST /api/terminals/<name>/choose {option, prompt: <hash of the lines shown>}` that answers only if the screen
   still shows that same choice.
4. **Machine messages and names.** The route drops `attachment` entries (where Claude Code keeps a message typed
   while it worked, `queued_command`), so such a message shows from here only if it was sent from here; it sits at
   its own time. It drops tool_use ids, so a hand-back is tied to its agent by name, not id; and its 3 MB window
   holds few messages when the chief of staff has read images (their data is inline): an agent's description falls
   out of it, which is why names are kept between runs. Wanted in the conversation route above: queued messages as
   the owner's, each Agent call's `description`, and the tool_use id with each hand-back. In the team route: the
   description per agent, and an agent whose last step is its hand-back reported done (it reads as "quiet" today).
5. **What waits for you** is read from its words (a "Waiting for you" list, a question that ends a message or stands on
   its own), so a question asked another way can be missed, a rhetorical one kept, and an answer typed without
   `About “…”:` doesn't settle one (`x` does). A list the chief of staff kept in a known place
   (`GET /api/claude/chief/asks`) would make it exact.

## Code

`cos-tui.ts` (entry) · `src/app.ts` (state, view, keys) · `src/rows.ts` (the conversation as rows) ·
`src/conversation.ts` (the transcript as turns, in time order) · `src/machine.ts` (what a user message is: the
owner's words or which machine shape) · `src/names.ts` (agents' names, finished means finished) · `src/guard.ts`
(what the composer holds back) · `src/focus.ts` (Tab order, picks that follow their item) · `src/tz.ts` (zones) ·
`src/wisp.ts`, `src/moods.ts` (the wisp and its mood) · `src/stats.ts`, `src/sys.ts` (the box) · `src/questions.ts` ·
`src/team.ts` · `src/layout.ts` · `src/theme.ts`, `src/ink.ts` (colours) · `src/clean.ts` (escape stripping,
redaction) · `src/sources/` (`demo.ts`, `live.ts`, `admin.ts`, `tmux.ts`, `fixture.ts`: made-up answers in the
admin's shapes, no real text).

```sh
npm run typecheck
npm test        # createTestApp: keys, composer, answering, sizes, escapes, sending only on submit; tmux -L cos-tui-test
```

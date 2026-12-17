# sp: the box from a terminal

`sp` shows the box and acts on it from any terminal (an SSH session, an admin
terminal, a phone's SSH app), with the admin up or down, and with the CPUs
pegged too. It reads `/proc`, tmux, systemd, Docker and the admin's files and
database itself. It is built on [tui](https://github.com/vercel-labs/tui)
(0.2.1, experimental) and runs on Node 24, which runs the TypeScript as it is.

```console
$ sp                    # the console, on Overview
$ sp procs              # …or on any tab: overview procs agents services docker logs load memory disk
$ sp top                # the console on Load
$ sp cockpit carsim-284 # an agent's cockpit (the admin opens it beside the terminal)
```

`/usr/local/bin/sp` links to `bin/sp` (install.sh sets it up).

## Times

The header's clock and the times at the start of log lines are shown where the person looking is, not in the
server's zone (UTC). Durations ("up 3d", "lease 2h left") stay as they are. The zone is the first of these that
names one Intl knows (an IANA name, like `Europe/Bucharest`):

1. `sp --tz <zone>`, then `SP_TZ`;
2. in an admin terminal, the browser's: the admin's pty bridge keeps it on the terminal's tmux session
   (`@spiridus-tz`, the last browser to attach wins), and sp reads it again every 15 s;
3. over SSH, what the client sent: `TZ`, else `LC_TZ`;
4. else the server's own, and the clock then names it ("19:20:05 UTC") when there's room.

SSH sends no zone by default. Once is enough: on your computer, `export LC_TZ=Europe/Bucharest` and add
`SendEnv LC_TZ` to the host in `~/.ssh/config` (the server's sshd accepts `LC_*` as it comes; `TZ` and `SP_TZ`
would need its `AcceptEnv`), or put `export SP_TZ=Europe/Bucharest` in your profile on the server.

ISO times with an offset are moved wherever they are in a line (journalctl's, Docker's, the deploy log's), and
nginx's own at the start of its error log's lines; other text in a line is left as it is.

## The wisp

The Spiridush wisp sits at the left of the console's header, drawn from the mark's own outline and eyes (the
admin's `src/brand/spiridus.ts`) in block elements: 3 rows (the header's two and the blank one under them), 4 on a
window 40 rows tall or more (the body then starts a row lower). It shows only where all the tabs still fit beside
it, from about 110 columns (112 here: it depends on the host's name) and 20 rows; narrower, the header is as it
was. The cockpit has none: its 42 columns are all information.

It moves as the mark does on the web (the blink, the tip's flicker and bob, the glance, the wink), and its mood is
the box's, by sp's own thresholds:

- **calm**: a blink every 7 s, a slow breath now and then, still in between;
- **busy** (CPU at a fifth of the box, over 6 s; back to calm under 15 %): its tip flickers;
- **strained** (CPU or memory at 75 %): it flickers faster, yellow;
- **worried** (CPU, memory or the root disk at 90 %, a load over the cores, or a needed service down: one failed,
  or admin, nginx, docker or postgres not running; admin-dev is off by design): it glances about, red.

A new mood comes in over 0.75 s, its colour rising from the base; back to calm from trouble, it winks. It's drawn
again only when its cells change (a few writes of about 40 bytes), 8 times a second at most and 4 while it
flickers; once the box is pegged (CPU at 90 %, a load over the cores) it moves only with the data, every 2 s.
`--no-motion`, `SP_NO_MOTION=1` or `NO_COLOR` keep it still (worried still looks aside); with no terminal (a pipe,
`TERM=dumb`) there's none. `SP_WISP_MOOD=busy` (or strained, worried) holds a mood, to look at it.

The art, the poses and the timing are `src/wisp.ts`, with no tui in it (`frame(time, mood, rows)` gives the cells),
so another tool can draw the same wisp.

## The console

Keys: `1`-`9` or `[` `]` switch tabs, `↑↓` pick a row, `q` quits. The line at
the bottom lists the keys of the part that has the keyboard.

**Where the keyboard is.** One part of the screen has it: a list, the log, the
filter, a picker, or the tabs. Tab goes to the next in reading order (the tabs
last) and round again, Shift+Tab back; nothing that isn't there to act on is in
the way. The part with it has its title in the accent colour with a bar `▌` at
its left, and its picked row lit (inverse, marked `▸`); another part's picked
row stays marked `▸` and bold, quiet. On the tabs, `←→` changes tab and `↓` or
Enter goes into it; the open tab is the one carved out of the bar, and `▸` and
the accent mark it when the tabs have the keyboard. Each tab keeps where the
keyboard was and the picked row, and a picked row stays on its item (a process,
a group, a service) as the list is read again: when it's gone, the nearest one
is picked. Marks, bars and weight say it without colour too (`NO_COLOR`, 256
colours, light or dark). When the tabs don't fit, the others show by number
and the open one in full.

Anything that stops something asks first, in a box that takes the keyboard
until it's answered and then gives it back. Its safe answer is first and has
the keyboard to start with: `n`, Escape or Enter cancels; `y` does it at once,
as does Enter after `→` or Tab.

- **Overview**: the box at a glance, then who's using it. A row each for CPU,
  memory, swap (only when there is some) and the root disk: the share, a bar
  coloured by level (yellow from 75 %, red from 90 %, the wisp's thresholds),
  and what that is (each core as a little bar, the gigabytes used and free, the
  disk's space left). Beside them the last 10 minutes of CPU and of memory, as
  graphs that start full from the stats history when it's fresh (read from its
  end only) and are sp's own 2-s readings after that; until there's something
  to draw they say `collecting…`. Their columns are quiet green while all's
  well and take the level's colour when it isn't. Then the services on a line:
  one down first and in red, one starting in yellow, the running ones as quiet
  dots (counted when they don't fit), admin-dev `off` as it's meant to be.
  Every part keeps its place whatever the numbers. Under it **who's using the
  box**: processes added up by who they
  belong to. That is an admin terminal (everything under its pane), a service,
  one of the admin's runs (their `spiridus-*` scope), a container, a project
  (by working directory), or a user. `↵` lists that owner's processes. `n`
  nices them all (19, or back to 0), `p` pauses or resumes them, and `k` stops
  them (SIGTERM, then SIGKILL after 3 s). A terminal's own shell, its Claude
  and the cockpits are left out, so the terminal survives.
- **Processes**: all of them, busiest first (`m` by memory, `t` as a tree), with
  who each is for. `/` filters and Escape clears it. `n` `p` `k` act on the
  process and everything under it, and `K` kills it at once. sp itself and what
  it runs in are never signalled. Other users' processes go through `sudo -n`.
- **Agents**: the admin's terminals with their project, CPU, memory, process
  count and ticket. `c` opens or closes the terminal's cockpit, and `↵` lists
  its processes. `n` `p` `k` act on what it started; Claude itself is left alone.
- **Services**: admin, admin-dev, nginx, PostgreSQL, Docker, genie-stats and
  code-server, with state, memory, CPU time and uptime. `r` restarts, `s` stops
  or starts, and `l` shows the unit's log. `d` deploys the admin (`admin-ctl
  deploy`) and `D` does it with migrations.
- **Docker**: containers with their CPU and memory (`docker stats`, in the
  background). `r`, `s` and `l` work as on Services.
- **Logs**: the services' journals, the admin's deploy log and nginx's error
  log, plus any unit or container opened with `l`. Tab moves between the list
  and the log; the log follows its end until you scroll up (End follows again),
  and its title says which lines are in view.
- **Load**: CPU and memory over 1h, 24h, 7d or 30d (`←→`, or `h d w m`), from
  the stats history (`.stats-history/history.jsonl`, one line a minute).
- **Memory**: RAM and swap, each project's memory (its processes and its
  agents', from the history, with the 24 h peak), and live memory by owner.
- **Disk**: the disks, Docker's own use, and a folder's contents by size, as a
  list or a squarified map (`v`). `↵` opens a folder and `⌫` goes up. `du`
  runs at the lowest CPU and I/O priority, as root when sudo allows, so the
  first look at `/` takes a minute or two. Results are kept for 2 minutes.

## The cockpit

`sp cockpit <terminal>` is the narrow pane (42 columns) the admin opens at the
right of a terminal from the gauge button in its title bar (the Agents tab's
`c` does the same). It shows:

- the ticket the agent holds, its project and status, and how the claim holds
  (while the terminal is open, or the lease left);
- the model and effort (Claude's own `--model` / `--effort`, else what its pane
  last said, else the ticket's "Delegated to …" line);
- the tokens the admin has counted for the session;
- how the review of the project's last push went, or one under way;
- the CPU of everything it started (as a share of the box, with its recent
  history as a graph in the same colours), memory, and how many processes are
  niced or paused;
- the processes, busiest first.

Keys: `n` nices the picked process and what's under it, `p` pauses or resumes
them, and `k` stops them. `N` `P` `K` do the same to everything the agent
started, and Claude itself is never touched. `q` closes the pane. The list and
the question look and behave as in the console.

The pane carries the tmux option `@spiridus-cockpit`. Everything the admin types
into a terminal or reads from it goes to its top-left pane (`mainPane` in
`admin/src/lib/terminals.ts`), so a brief never lands in the cockpit.

## How it reads the box

- Processes: `/proc/<pid>/stat` every 2 s; command, user, working directory and
  cgroup once per process.
- Terminals: `tmux list-panes -a` on the default server, so it sees the admin's
  `admin-<name>` sessions.
- Tickets: the admin's database through `psql`. `DATABASE_URL` comes from
  `admin/.env.local` (or the environment) and is handed to psql as `PG*`
  variables, so the password never appears in a process list.
- Tokens: `/tmp/projects/terminal-tokens.json`. Reviews: `.review/results` and
  `.review/live`.
- Services: `systemctl show`. Docker: `docker ps` / `stats` / `system df`.

## Projects: tui for their own CLIs

`TUI.md` covers when and how a project's CLI or long job should use tui.
`templates/batch-job/` is a starting point for a long parallel job that plays
fair on this shared box.

## Developing

```console
$ npm test                                       # core, the screens (createTestApp), the template
$ ../../admin/node_modules/.bin/tsc -p .         # types, with the admin's TypeScript
```

The screens are plain functions over their data (`consoleApp`, `cockpitApp`),
so the tests draw them on a screen of their own with made-up data and press
keys. `src/core.ts` holds the parsing and the sums and is tested on its own;
`src/focus.ts` the picked row's rules and the tabs' labels, `src/stats.ts` the
Overview's box block (its layout, the services' line), `src/ui.ts` the shared
look (the focus, the tables, bars and graphs, the question).

The focus is tui's: each part that takes keys is a focusable part drawn in
reading order, and the question is a trap. tui has no call to move the focus,
so `focusOn` sets `frame.focused` the way tui's own agent server does.

A native build (`scriptc build sp.ts`, about 2 ms to start instead of Node's
~100 ms) needs clang and scriptc. scriptc's npm install script fetches its
compiler, so it isn't run without someone approving it.

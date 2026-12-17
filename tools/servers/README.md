# servers: a project's work servers, and who runs what on them

`servers` starts, stops and reads jobs on a project's work servers (armata's
eight training servers, t1 to t8) so that whoever looks can tell what each
server is doing, for which ticket, started by which agent. The admin's
**Servers** tab (a project's tab, only on projects with servers configured)
shows the same thing for the owner; see admin/AGENTS.md, "Work servers".

```console
$ servers list [SERVER] [--json]      # every server: free or working, CPU, memory, disk, what runs and for whom
$ servers jobs SERVER                 # the jobs recorded there, running and recent
$ servers run SERVER --ticket N --what "plain words" --folder ~/armata [--log runs/x.log] [--force] [--as NAME] -- COMMAND ...
$ servers stop SERVER JOB [--kill] [--as NAME]
$ servers log SERVER JOB [-n 40]
```

`servers` is `/opt/project/tools/servers/servers` (Python 3, standard library
only). `--project SLUG` picks the project; without it, `$SERVERS_PROJECT`,
then the one whose folder you're in (under `/opt/project/projects/<slug>`),
then the only one configured. Exit codes: 0 done, 1 the job ended at once (its
error is printed), 2 refused or a bad request, 3 the server is busy.

## Starting a job

```console
$ servers run t3 --ticket 945 --what "Training run g-s7: the Sentinel weighted" --folder ~/armata-g \
    --log runs/g-s7.log -- npm run lite:train -- --from runs/G.2-save.json --out runs/g-s7.json
t3: started job 20261217-190356-e956 (pid 2120742); its log: /home/genie/armata-g/runs/g-s7.log
see it: servers log t3 20261217-190356-e956 · stop it: servers stop t3 20261217-190356-e956
```

- **`--what`** is what the owner reads on the Servers tab: one line, plain
  words, what it is and what it's for ("Final check of g-s5's finalists", not
  "lite:final"). Up to 200 characters.
- **`--ticket`** the ticket it's for (`none` when there isn't one).
- **`--folder`** where it runs, on the server: `~`, `~/…` or an absolute path
  inside the server's home folder; it must exist.
- **`--log`** its log, a path inside the folder (`runs/g-s7.log`); without it
  the log is kept beside the job's record. Both stdout and stderr go to it.
- The command is everything after `--`, an argument list run **without a
  shell** (`bash -c '…'` if the job wants one). Nothing given here passes
  through a shell, on this box or on the server.
- **Busy servers are refused** (exit 3, saying with what): a server is busy
  while one of its recorded jobs runs, or while work is found running there
  without a record (node, tsx, npm, python and the like, or armata's
  `scripts/lite-*` / `lite:*` under any user). `--force` starts it anyway, for
  work meant to share a server.
- **Who started it** is read from your terminal: in the admin's terminals
  (tmux sessions `admin-<name>`), the terminal's name and tmux's session id and
  creation time, and the kind of agent and its model from the processes above
  you (`claude --model opus`, `codex -m gpt-5.5`; none named, none shown).
  Outside the admin's terminals, `--as NAME` says who you are; without either,
  `run` is refused. A terminal renamed since keeps its jobs: the admin finds it
  again by tmux's session id and creation time, which a rename keeps, and shows
  its current name ("Started by Ramona, its terminal renamed Rosa since"). A
  terminal closed since shows its old name, "(closed)".

The job runs on after the ssh connection closes: a keeper process (its own
session, no terminal, nothing of ssh's open) starts the command in a session
of its own with `SPIRIDUS_JOB=<id>` in its environment, waits until every
process the job started has ended (it is their subreaper, so even ones that
leave their parent are waited for), and then writes how it ended. A server
reboot ends it; it then shows as lost.

## Progress

The Servers tab shows progress and time left only when the log says them:

- armata's `lite:final` ("243 battles across 3 maps…", then "Map 3001 done
  (81/243 battles)"), `lite:train` (its header's "N generations", then its
  "gen N: won a/b …; S s" lines; a run "until stopped" gets no time left) and
  `lite:duel` (its battle lines, against its `--maps`; its log says nothing
  until the end, so most of a duel shows none);
- any job that prints a line `progress DONE/TOTAL [UNIT]` ("progress 3/10
  maps"). To have a script's progress shown, print that.

Time left is the time per step so far times the steps left. A log that has
said nothing for three times the time a step takes (20 minutes at least) is
flagged as gone quiet.

## Stopping

`stop` sends SIGTERM once to each process of the job (the keeper's
descendants, and any process of yours carrying its `SPIRIDUS_JOB`), and the
job counts as running until they have all ended. Once, because armata's
`lite:train` saves the generation it's on at the first SIGTERM and quits
without saving at a second. `--kill` sends SIGKILL instead. The record keeps
who stopped it.

## What's kept on a server

```
~/.spiridus/jobs/<id>/            the id: UTC date and time, 4 random hex digits (20261217-190356-e956)
  job.json    what, ticket, project, agent (name, tmux session id and creation, kind, model), folder,
              command, log, started, the keeper's pid, the box it came from
  exit.json   written when it ends: code, signal, error (127: the command isn't there), ended
  stop.json   who asked it to stop, when, whether killed
  log         its log, unless --log put it in the folder
  keeper.err  the keeper's own errors, if any
```

Nothing is ever deleted there: remove old job folders by hand if they pile up
(the probe reads the last 60 and shows 8 finished ones).

## How it talks to a server

One ssh call per action: `ssh -T -o BatchMode=yes -o ConnectTimeout=5 …
-i KEY -o IdentitiesOnly=yes -p PORT -l USER -- HOST "python3 -I -"`, the
program (`remote.py`) on stdin, and the request appended as its last line,
`main("<the request as a JSON string>")`: Python reads a JSON string as a
string literal, so the request reaches the program as the same data whatever
it holds. The server needs Python 3.6 or later (t2 has 3.9, the others 3.12),
nothing installed. The answer is one JSON line. Only the key's path is read
here; the key itself is used by ssh alone.

`probe` (what `list` and the admin ask) reads `/proc` and the job folders only:
CPU (two samples half a second apart), memory, the disks of `/` and the home
folder, each job's processes, CPU time and memory, its log's first 4 KB and
last 24 KB, and work found running without a record, grouped by session, with
how it was started (a systemd unit, tmux, an ssh session, or detached) and its
log when its stdout is a file. It changes nothing.

## Configuration

A project's servers are in `/opt/project/.machines/<project>.json`, outside
git (`$MACHINES_DIR` for another folder; the admin reads the same file):

```json
{
  "ssh": { "user": "genie", "key": "~/.ssh/armata_trainers" },
  "servers": [
    { "name": "t1", "host": "192.0.2.11" },
    { "name": "t2", "host": "192.0.2.12", "note": "AlmaLinux 9, SELinux" }
  ]
}
```

`machines.example.json` here is a whole example. Each server may set its own
`user`, `key` and `port` (22 by default). Names are short (`a-z 0-9 _ -`),
hosts an IPv4 or IPv6 address or a host name, keys `~/…` or an absolute path;
anything ssh could read as an option is refused.

## Tests

```console
$ cd /opt/project/tools/servers && python3 -m unittest test_servers
```

The configuration's checks, the quoting (a request full of quotes, `$(…)`,
backticks and newlines reaches the program unchanged), how an agent is known,
and `remote.py` run on this box in a home folder of its own: a job that
outlives the call, is stopped and waited for, fails with its code and last
lines, isn't there (127), leaves a child behind; injection attempts; folders
outside the home refused; the probe.

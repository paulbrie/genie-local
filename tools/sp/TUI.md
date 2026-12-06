# tui for a project's own tools

[tui](https://github.com/vercel-labs/tui) (`npm i tui@0.2.1`, Node 24+,
experimental) is what `sp` is built with. Reach for it when a project needs a
command people watch: a long job, a dashboard, a picker. A command that only
prints a result doesn't need it.

## A long job on this box

The box is shared: a dozen agents, their dev servers and browsers, and the
people using it, on 16 cores. A job that takes every core starves them all (an
agent's 12 simulation workers once took the whole box). Start from
`templates/batch-job/` (its README says how). It:

- runs **half the cores** by default (`--workers N` or `WORKERS` to change it),
  never more workers than items;
- runs at **nice 10**, every thread of it (`--nice N`), so interactive work goes
  first;
- shows its **progress live** on a terminal: a bar, the rate, the ETA, each
  worker's item, `q` to stop after what's running. Elsewhere it logs a line
  every 5 s. An agent's shell isn't a terminal, so an agent gets the lines
  without asking;
- stops on the first Ctrl+C after what's running, and at once on the second.

If a job needs more of the box, say so on its ticket rather than raising the
defaults. `sp` (Overview, or the agent's cockpit) shows what any job costs.

## Building a screen

- `runApp({ view, keys })` redraws the whole screen from your state: `view`
  draws with `text`, `split`, `paint`, the components (`Table`, `Listbox`,
  `ScrollArea`, `Tabs`, `Dialog`, `Input`) and `drawMeter`, `drawSparkline` and
  `createChart`. `keys` gets what no focused component took.
- `runApp({ rows: N, ... })` draws in N rows under the command instead of
  taking the screen: progress, a prompt. Its last frame stays.
- `tui/prompt` covers the simple cases: `text`, `select`, `confirm`,
  `spinner`, `progress`.
- Make the screen a function of data you pass in, as `progressView` in the
  template and `consoleApp` in `sp` are. Then it can be tested.

## Testing it

`createTestApp({ columns, rows, view, keys })` runs the app with no terminal.
`press("q")`, `type("abc")` and `click(x, y)` drive it, and `screen()` returns
the lines as text. See `templates/batch-job/job.test.ts` and
`tools/sp/src/apps.test.ts`. Run with `node --test`.

## Agents using it

`runApp({ agent: agentServer({ name, allow }) })` (from `tui/agent`) lets an
agent read and drive the running app over MCP (`yourapp mcp`). Give an
`allow` that refuses what shouldn't be done without a person.

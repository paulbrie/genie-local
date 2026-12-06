# batch-job: a long job that plays fair on a shared box

Worker threads over a list of items: half the cores, every thread at nice 10,
progress drawn live on a terminal and logged elsewhere (`../../TUI.md` says
why).

```console
$ cp -r /opt/project/tools/sp/templates/batch-job scripts/my-job
$ npm i tui@0.2.1
$ node scripts/my-job/job.ts                 # --workers N, --nice N, --no-tui
```

- `task.ts`: **the only file to change**. `items()` lists the work and
  `work(item)` does one item in a worker thread. Throw to count it as failed.
- `job.ts`: the harness. It hands out items one at a time, counts, draws, and
  stops cleanly.
- `plan.ts`: the defaults and the arithmetic (pure, tested).
- `view.ts`: the progress screen, a function of the progress (tested with
  `createTestApp`).
- `job.test.ts`: `node --test scripts/my-job/job.test.ts`.

The job exits with 1 when any item failed and lists the failures after its last
frame.

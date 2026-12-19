A small TypeScript project (Node 24, tests with node:test) has a failing test. Here are its files:

{{files}}

Running `node --test test/pagination.test.ts` gives:

```
not ok 2 - pageCount: a partial last page counts
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

  2 !== 3
```

Fix the bug in src/pagination.ts so that every test passes. Change only src/pagination.ts; the tests are right.

Answer with a unified diff (as `git diff` prints it, paths a/... and b/... from the project's top) and nothing else.

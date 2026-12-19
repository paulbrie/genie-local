A small TypeScript project (Node 24, tests with node:test). Here are its files:

{{files}}

`slugify` has a bug: accented letters are not turned into their plain letters. The intended behaviour: "é" becomes "e", "ü" becomes "u", "ç" becomes "c", and so on; everything else stays as it is now.

Don't fix the bug. Write a new test file, test/slug-accents.test.ts (node:test and node:assert/strict, importing `slugify` from "../src/slug.ts"), that fails on the current code because of this bug, and passes once the bug is fixed.

Answer with a unified diff (as `git diff` prints it, paths a/... and b/... from the project's top) that adds only that new file, and nothing else.

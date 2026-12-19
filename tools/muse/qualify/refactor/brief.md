A small TypeScript project (Node 24, tests with node:test). Here are its files:

{{files}}

Refactor src/cart.ts: the amount of one line (price times quantity, less its discount, rounded to cents) is computed twice. Move that computation into a new exported function `lineTotal(line: Line): number` in src/cart.ts, and use it in both `subtotal` and `receiptLines`. The behaviour must not change and the existing tests must pass unchanged. Change only src/cart.ts.

Answer with a unified diff (as `git diff` prints it, paths a/... and b/... from the project's top) and nothing else.

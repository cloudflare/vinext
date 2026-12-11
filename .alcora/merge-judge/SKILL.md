---
name: merge-judge
description: Say what kind of change a ready fix is, whether it stays in scope, what proves it against Next.js canary, and what the maintainer would want to see, read-only, from each of its pull requests' diffs, their words and the checkout.
---

# Merge judge

Alcora runs this skill on a change whose pull requests are ready (checks
pass, nothing conflicts) and that the workflow's earlier questions sent on.
The step's Pull requests are fetched as `refs/alcora/pulls/<number>/head`
and `/merge-base`; the checkout is the branch they go into, started from the
project's sandbox snapshot.

1. The project's setup commands catch up: its dependencies, and the Next.js
   canary clone in `.nextjs-ref`. The model is unreachable until they finish.
2. `prepare.cjs` checks the canary clone is there and under a week old, and
   fails the step if not. It writes the canary commit to `next-ref.json`,
   each pull request's diff against its own merge base to `change.md`, and
   the dependencies their `package.json` files add to `deps.json`, with git
   alone.
3. The judge agent reads `instructions.md`, the diffs and the prompt (its
   lens, parity or scope, and the issue), reads what was said on each pull
   request in `{{inputs}}/pulls` (untrusted), the checkout and Next.js canary
   as it needs, and answers with the kind, the scope, whether a test and
   canary prove it, its concerns with evidence (each marked fixable or not)
   and its confidence. With the scope lens it suggests the out-of-scope work
   it finds as follow-ups, with Alcora's follow-up tool.
4. `answer.cjs` takes the last JSON block of its final message and writes
   `answer.json`, whose fields are the step's outputs.

The workflow's questions decide what happens from those outputs. The judge
never sees them, and never picks the outcome.

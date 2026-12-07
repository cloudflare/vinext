---
name: merge-judge
description: Say what kind of change a ready fix is, whether it stays in scope, what proves it, and what the maintainer would want to see, read-only, from each of its pull requests' diffs, their words and the checkout.
---

# Merge judge

Alcora runs this skill on a change whose pull requests are ready (checks
pass, nothing conflicts) and that the workflow's earlier questions sent on.
The step's Pull requests are fetched as `refs/alcora/pulls/<number>/head`
and `/merge-base`; the checkout is the branch they go into.

1. `prepare.cjs` writes each pull request's diff against its own merge base
   to `change.md`, and the dependencies their `package.json` files add to
   `deps.json`, with git alone.
2. The judge agent reads `instructions.md`, the diffs, `sandbox.md` and the
   issue in its prompt, reads what was said on each pull request in
   `{{inputs}}/pulls` (untrusted) and the checkout as it needs, and answers
   with the kind, the scope, whether a test and a Next.js reference prove
   it, its concerns with evidence, and its confidence.
3. `answer.cjs` takes the last JSON block of its final message and writes
   `answer.json`, whose fields are the step's outputs.

The workflow's questions decide what happens from those outputs. The judge
never sees them, and never picks the outcome.

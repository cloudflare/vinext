# Merge judge (vinext)

A skill: a read-only agent (Claude Opus) says what kind of change a ready fix
is and whether it stays in scope, checks what it says about Next.js against
a canary clone, and looks for what vinext's maintainer wants to see before a
merge. **Merge ready fix** runs two of it side by side, one with each lens,
only on a change none of its earlier questions sent to a person.

- **What it needs:** a project setup command that keeps a shallow sparse
  clone of vercel/next.js's `canary` in `.nextjs-ref` (`packages/next/src`,
  `test/e2e`, `test/unit`), so the sandbox snapshot holds it and each step
  only fetches what changed. The step starts from the snapshot. Without the
  clone, or with one over a week old, `prepare.cjs` fails the step: the judge
  never runs without the Next.js it checks against.
- **What it reads:** the step's **Pull requests** (give it Check merge
  state's `pulls`), which Alcora fetches as `refs/alcora/pulls/<number>/head`
  and `/merge-base`. `prepare.cjs` writes each one's diff against its own
  merge base with git alone, before the agent, running nothing from the
  repository, so a stack's layers and pull requests side by side read the
  same way. The agent also reads what was said on each
  (`{{inputs}}/pulls/*.untrusted.json`: title, description, comments and
  reviews, including the pull request's Behaviour table), the issue in its
  prompt, fenced as untrusted, the checkout of the branch they go into with
  its dependencies, and Next.js canary (Read, Grep and Glob; it can't run
  anything).
- **Its lens:** the prompt says `parity` (go deepest on Behaviour rows, test
  assertions and the canary reference) or `scope` (go deepest on the kind,
  the scope, the proof and the concerns). Either way it answers every field.
- **What it finds without the model:** `dependencies_added`, each package a
  `package.json` takes from a source at a head that it didn't take it from
  at its merge base, in any dependency field or its overrides. A version
  bump isn't one, nor a `workspace:`, `file:` or `link:` package. A package
  moved off its workspace, to another package by an `npm:` alias, or to a
  git or URL source is. It reads `package.json` files alone, not the
  lockfile. When the check didn't run, it isn't empty. `next_ref` is the
  canary commit it read.
- **What it can't do:** reach the forge (the step grants it nothing), or
  decide whether the change merges: the workflow's questions do, from its
  outputs.
- **What it gives:** `kind`, `scope`, `tested`, `next_reference` (it found
  the behaviour in canary), `concerns` (each an `id`, whether the change's
  author could fix it, `fixable`, and its evidence), `concern_count`,
  `fixable_count` and `fixable` (Markdown bullets of the fixable ones, for
  the comment that sends them back), `follow_ups` (out-of-scope work, which
  never holds the change), `confidence`, and `report`, Markdown shown in full
  on the run. `answer.cjs` takes them from the last JSON block of its final
  message. Any value the questions don't know reads as the one that sends
  the change to a person, a concern it didn't mark fixable needs a person,
  and a judge that didn't finish fails the step.

[`instructions.md`](instructions.md) is what it's told: canary is the parity
target, the kinds, what is in scope (the issue's cases and the same mistake
at its other sites; everything else is a follow-up), what proves a fix, that
every changed test assertion must follow from the behaviour change, how to
weigh a Behaviour table (a map of what to check against canary, never
evidence), the concerns, which come from changes the maintainer has pushed
back on before, and which of them the change's author can fix. A concern sent
back once and answered is never fixable again. The project's guidance
(AGENTS.md, which lists the accepted deviations) is read with it.

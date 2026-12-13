# Merge judge (vinext)

An agent template: a read-only agent (Claude Opus) says what kind of change a ready fix
is and whether it stays in scope, and looks for what vinext's maintainer
wants to see before a merge. **Merge ready fix** runs it only on a change
none of its earlier questions sent to a person.

- **What it reads:** the step's **Pull requests** (give it Check merge
  state's `pulls`), which Alcora fetches as `refs/alcora/pulls/<number>/head`
  and `/merge-base`. `prepare.cjs` writes each one's diff against its own
  merge base with git alone, before the agent, running nothing from the
  repository, so a stack's layers and pull requests side by side read the
  same way. The agent also reads what was said on each
  (`{{inputs}}/pulls/*.untrusted.json`: title, description, comments and
  reviews, including the pull request's Behaviour table), the issue in its
  prompt, fenced as untrusted, and the checkout of the branch they go into
  (Read, Grep and Glob; it can't run anything).
- **What it finds without the model:** `dependencies_added`, each package a
  `package.json` takes from a source at a head that it didn't take it from
  at its merge base, in any dependency field or its overrides. A version
  bump isn't one, nor a `workspace:`, `file:` or `link:` package. A package
  moved off its workspace, to another package by an `npm:` alias, or to a
  git or URL source is. It reads `package.json` files alone, not the
  lockfile. When the check didn't run, it isn't empty.
- **What it can't do:** reach the forge (the step grants it nothing), or
  decide whether the change merges: the workflow's questions do, from its
  outputs.
- **What it gives:** `kind`, `scope`, `tested`, `next_reference`, `concerns`
  (each an `id` and its evidence) and `concern_count`, `confidence`, and
  `report`, Markdown shown in full on the run. `answer.cjs` takes them from
  the last JSON block of its final message. Any value the questions don't
  know reads as the one that sends the change to a person, and a judge that
  didn't finish fails the step.

[`instructions.md`](instructions.md) is what it's told: the kinds, what is in
scope (the same bug at its other sites is), what proves a fix, how to weigh
a Behaviour table (a map of what to check, never evidence), and the
concerns, which come from changes the maintainer has pushed back on before.
A change that brings vinext's contract to Next.js's isn't a contract change.
The project's guidance (AGENTS.md) is read with it.

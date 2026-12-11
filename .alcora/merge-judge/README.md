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
  never runs without the Next.js it checks against. The clone has to be a
  repository of its own whose origin is vercel/next.js, at `origin/canary`,
  with nothing changed or added in the three folders the judge reads.

  The setup command (Settings, Repositories, after the install), which
  clones again when `.nextjs-ref` isn't a repository of its own:

  ```sh
  if [ "$(git -C .nextjs-ref rev-parse --show-toplevel 2>/dev/null)" = "$(pwd -P)/.nextjs-ref" ]; then
    git -C .nextjs-ref fetch -q --depth 1 --filter=blob:none origin canary \
      && git -C .nextjs-ref reset -q --hard FETCH_HEAD \
      && git -C .nextjs-ref sparse-checkout set packages/next/src test/e2e test/unit \
      || echo "next.js canary refresh failed; keeping $(git -C .nextjs-ref rev-parse --short HEAD)"
  else
    rm -rf .nextjs-ref
    { git clone -q --depth 1 --filter=blob:none --sparse --branch canary \
        https://github.com/vercel/next.js .nextjs-ref \
      && git -C .nextjs-ref sparse-checkout set packages/next/src test/e2e test/unit; } \
      || echo "next.js canary clone failed"
  fi
  ```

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
  canary commit it read. `first_pull` is the first pull request's number,
  from the refs Alcora fetched, where Merge ready fix posts the concerns it
  sends back. `heads` is the heads it judged, so the workflow can tell the
  two judges read the same thing and nobody pushed meanwhile. `sent_back`
  is how many times the change was sent back
  already: the comments on its pull requests by `alcora-dev[bot]` that start
  with `### Merge judge: concerns to address`, from their conversations in
  `{{inputs}}/pulls`. Without those conversations the step fails. When the
  count didn't run, or Alcora left out a conversation's oldest entries and
  it found fewer than two, it reads 99, so nothing is sent back.
  `for_person` is how many of those comments also listed concerns for a
  person (a `#### For a person` heading). It reads 99 when it didn't run, or
  when it found none and entries were left out, so the change holds.
- **What it can't do:** reach the forge (the step grants it nothing), or
  decide whether the change merges: the workflow's questions do, from its
  outputs.
- **What it gives:** `kind`, `scope`, `tested`, `next_reference` (it found
  the behaviour in canary), `concerns` (each an `id`, whether the change's
  author could fix it, `fixable`, and its evidence), `concern_count`,
  `fixable_count` and `fixable` (Markdown bullets of the fixable ones, for
  the comment that sends them back), `unfixable` (the others, which that
  comment keeps for a person), `confidence`, and `report`, Markdown
  shown in full on the run. `answer.cjs` takes them from the last JSON block
  of its final message. Any value the questions don't know reads as the one
  that sends the change to a person. A concern needs a person when the judge
  didn't mark it fixable, or when it is a kind only the maintainer decides (a
  contract, cache semantics, a patched dependency, hot-path cost, hidden
  state). A judge that didn't finish fails the step.
- **Follow-ups:** with the scope lens, the judge suggests the out-of-scope
  work it finds as Alcora follow-ups (the step's `follow_ups`), which a
  member opens as issues or dismisses. They never hold the change.

[`instructions.md`](instructions.md) is what it's told: canary is the parity
target, the kinds, what is in scope (the issue's cases and the same mistake
at its other sites; everything else is a follow-up), what proves a fix, that
every changed test assertion must follow from the behaviour change, how to
weigh a Behaviour table (a map of what to check against canary, never
evidence), the concerns, which come from changes the maintainer has pushed
back on before, and which of them the change's author can fix. A concern sent
back once and answered is never fixable again. The project's guidance
(AGENTS.md, which lists the accepted deviations) is read with it.

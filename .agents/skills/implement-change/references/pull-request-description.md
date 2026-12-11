# A pull request's description

Write it for the maintainer who reviews it: what they need to check the
change quickly, and nothing else. Short paragraphs, lists, and a table where
it compares cases; names of files, functions and commands in backticks. No
section without something to say, and no closing summary.

When the issue is to be closed by the pull request, its first line is the
closing line (`Fixes #12`), as the project or your environment gives it.

## A fix (a bug, a security report, a performance problem)

- **An opening, with no heading:** what should happen and what the project
  did instead, in a paragraph or two, naming the reference the right
  behaviour comes from, when there is one.
- `## Root cause`: why it happened, naming the files and functions.
- `## Fix`: what changed, and what it deliberately leaves alone. Say what
  changes for other users, if anything does.
- `## Behaviour`, `## Tests`, `## Validation`, `## Performance` and
  `## Not in this PR`, as below.

## A feature

- **An opening, with no heading:** what it adds and why, from the issue: the
  problem it solves for the people who asked, in a paragraph or two.
- `## Design`: how it works, naming the files and modules, and what it
  deliberately leaves out. When there was a real choice, the alternatives
  you turned down, and why, in a sentence each. Say what changes for other
  users, if anything does: a new option and its default, a new API, new
  behaviour where there was none.
- `## Behaviour`, `## Tests`, `## Validation`, `## Docs` and
  `## Not in this PR`, as below.

## A docs change

An opening, with no heading, saying what was wrong, out of date or missing,
then `## Changes` (each page and what changed on it), `## Validation` and
`## Not in this PR`, as below.

## The sections the kinds share

- `## Behaviour`: how the project behaves, as someone using it sees it, in
  each scenario the change touches: what a request returns, what is
  rendered, what a build or a command does, which error is raised, not
  which functions run. When the project follows a reference (another
  implementation it matches, a specification, its documentation), set it
  side by side with that, with a row per scenario:

  | Scenario                            | Reference | Before   | After    |
  | ----------------------------------- | --------- | -------- | -------- |
  | A redirect from a page with a query | Keeps it  | Drops it | Keeps it |
  | The same, from an API route         | Keeps it  | Keeps it | Keeps it |

  Name the reference and its version in the header (`Upstream 4.2`, say),
  and add the scenarios nearby that a reviewer would ask about, even where
  nothing changes. Where the project still differs from the reference after
  the change, keep the row and say why. Under the table, say how you know
  what the reference does: a run of it, its source, its tests. Without a
  reference, the column is what should happen. For a feature, Before is what
  the project did without it: often nothing, or an error.

- `## Tests`: each test added or changed and what it checks; for a fix, how
  it failed without the fix.
- `## Validation`: each command you ran and its result, such as
  `` `npx vitest run tests/router.test.ts`: 42 passed ``. Name what you
  could not run, and why. Never claim a run that didn't happen.
- `## Performance`, when the issue is a performance problem or the change is
  on a hot path (a build, every request): what you measured, before and
  after, or why you didn't.
- `## Docs`, for a feature: what you changed in the project's docs, or why
  nothing needed it.
- `## Not in this PR`, only when there is something: related gaps you found
  and left, and why. Note each as a follow-up too, when you can.

## Updating it

When a later push changes what the description says (the change, the tests,
what you ran), update it to describe the pull request as it is now, in the
same shape, not as a log of rounds. If the title no longer says what the
change does, fix it the same way, in the same form. Leave either as it is
when nothing it says changed.

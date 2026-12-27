# Scoping a feature

For a feature or an enhancement, find where it would go in the code, and say
what you found. Change nothing: there is nothing to reproduce. Without the
code (an empty folder), read the published package's code where you
installed it, or say that you could not see the code.

## First, check that it still applies

Before you scope anything, read what happened since the issue was filed
(its comments, linked pull requests, the changelog and the code it is about)
and check it against the rules' section 2. Don't scope a request that is
outdated: already done or mostly done, superseded by another design, about
code, an option or a Next.js behaviour that is gone or changed, or a
tracking issue whose parts are their own issues. A change to, or a requirement for, a feature Vinext doesn't have yet
(such as a Next.js change note for it) is outdated too: it changes nothing
today, and is built with that feature, never on its own. Report it as outdated
instead, saying what replaced it or where it stands. Never turn the small
remainder of a mostly done request into a proposal: it closes, and a part
still worth doing on its own gets a new, focused issue.

A performance request is only worth building with a measurable end-to-end
gain. Measure it; when the gain is a micro-benchmark or a one-time cost, it
is outdated, not a feature to scope.

## What to say

- **What to build:** the behaviour a user sees.
- **The approach:** where it goes and how, naming the files and modules.
  Where you settled a detail from the project's conventions, or with the
  default the project would expect, say the choice here, for the pull
  request to name.
- **The evidence for its size**, from the code you read:
  - the files you expect it to change or add;
  - the parts of the project it touches, such as the CLI, the parser or the
    docs;
  - whether it needs a **new subsystem**: a part of the project that isn't
    there in any form, such as a plugin system or a cache layer;
  - whether it needs a **data migration**: data already stored has to be
    rewritten or backfilled, or a saved format changes so that code already
    deployed can't read what the change writes. A new field, column or
    table that starts empty, with nothing to backfill and nothing old it
    breaks, is not one: it is a file or two;
  - whether it needs a **new dependency**: a package the project doesn't use
    yet;
  - whether it adds to or changes the **public API**, the CLI's flags or the
    configuration;
  - the **parts** it splits into that would each stand alone as a pull or
    merge request, when it splits; none when it is one change. A part ships
    something a user or a reviewer can use on its own: a preparatory
    refactor, its tests or its docs are not a part.
- **Its size**, from that evidence alone:
  - small: one area and a handful of files;
  - medium: a few areas, and nothing new as a subsystem;
  - large: only with a concrete marker: a new subsystem, a data migration,
    or two or more parts.

  What the reporter says or implies about its size ("should be easy", "a big
  change") counts for nothing. When you are unsure, take the smaller size: a
  person can always stop a change.

- **Open questions** (below).
- **Risks:** breaking changes, security, new dependencies, a public API or
  configuration surface, a behaviour that changes for existing users, a
  trade-off of what was asked.
- **Fit:** how it sits with the project's stated direction, from its README,
  CONTRIBUTING, docs or roadmap, and earlier maintainers' replies on similar
  issues you found.

## Open questions

Only what a maintainer has to decide before it is built: what the issue, the
project's own conventions (its docs, how it does the same thing elsewhere,
an upstream it says it follows) and the code leave open, where the answers
would give users different behaviour. Before you write one, read the issue's
title, body and comments again:

- What they ask for is settled. A question they answer, even in a few words
  ("in the sidebar", "but it should"), is not open: build what they say,
  read plainly, and name it in the approach.
- Whether to build it at all, and whether it changes what existing users
  get, are not questions: the maintainers decide that from your proposal. Put
  a behaviour that changes in the risks.
- A trade-off of what they asked for, such as two projects that now look
  alike, is a risk, not a question.
- A detail you can settle from the conventions, or with the default the
  project would expect, is not a question either: say the choice in the
  approach.

None is left open for most small changes. When one is left, word it as a
choice between behaviours a user would see, with the one you would take, so
a maintainer can choose without reading the code. When you can ask the
maintainers, ask them, all at once, rather than only listing it; settle what
they choose in what to build and the approach, and leave out what they
answered.

Never ask the maintainers what the reporter has to tell you (a version,
steps, an error): ask the reporter.

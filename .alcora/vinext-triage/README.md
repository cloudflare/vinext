# Vinext issue triage

Vinext's fork of Alcora's `alcora/triage-issues` 8.1.0. It triages with
Vinext's own skill and rules (`.agents/skills/issue-triage`), and it closes
what no longer applies instead of keeping it open for someone to answer:

- An issue that **no longer applies** to the current code (a bug that
  couldn't be reproduced or is already fixed, or a request that is outdated:
  shipped, superseded or about something gone) is closed as completed (**Closed**), with a reply that opens with
  what triage found and says to open a new issue if it still happens on the
  latest release. It
  used to wait on the reporter, which kept months-old issues that were long
  fixed open.
- **Ready to implement?** answers `outdated` for a feature that no longer
  applies: already done or mostly done, superseded by another design, about
  code, an option or a Next.js behaviour that is gone or changed, a tracking
  issue whose parts are their own issues, a change for a feature vinext
  doesn't have yet (built with that feature, never on its own), or a performance change with no
  measured end-to-end gain. Who filed it, a maintainer included, doesn't
  change that. It closes as not planned (**No action needed**), with a
  reply. Before, an old maintainer request was taken as decided and
  implemented even when triage found the code had moved on.
- A feature that is **not a fit** closes as not planned with a reply,
  instead of waiting in Needs maintainer response.

It replaces `alcora/triage-issues`, so a project's Issue triage workflow from
that package updates to this one in place, keeping its runs and settings.

The rest is as upstream describes below.

Triages each new issue, on GitHub or reported in Alcora, and moves it to the
state its outcome calls for. It starts three ways: **Issue opened** (set its
source to take only one of GitHub or Alcora), **Triage an issue** by hand from
the issue's page, and **Moved to New**, an Issue state changed trigger, so
moving an issue back to New, by hand, by a reply (Issue triage, on a reply)
or by reopening it, triages it again. **Moved to New** cancels a triage of the
issue that is still going.

1. **Triaging** moves the issue to Triaging, only from New, the state its
   triggers see it in: a run that waited in the queue while someone moved
   the issue on, such as a maintainer who moved it to Needs implementing or
   closed it, stops there, leaving the issue where they put it: the rest is
   on Triaging's **Moved** branch. A run a member started (**Triage an
   issue**, Run again, Simulate again, or a Reclassify) moves it from any
   state, since they asked for it (**From any state when a person starts the
   run**), and reopens a closed one. Should the run fail or be cancelled
   while the issue is still in Triaging, it moves on to **Needs maintainer
   response** as the run ends (**When the run ends**), with a note that says
   so. **Mark in triage** labels it `triage: in progress` until triage ends,
   however it ends.
2. **Spam?** asks Clef Flash whether it is genuine, advertising, a scam,
   gibberish or off topic, given the repository's name. Anything but genuine
   gets an explanation, the `spam` label, and moves to **No action needed**,
   closed as not planned (before 7.3.1, to **Closed**, as completed, which
   Workers issues took for fixed and sent back to New when the error came
   again). The reporter's reply, which the spam reply asks for if it's a
   mistake, sends it back to triage through Issue triage, on a reply. Asking
   about each kind separates spam from short, real issues better than one yes
   or no.
3. **Duplicate?** checks the rest for an earlier issue about the same problem
   with the Issue duplicates agent template and skill, in a sandbox that clones nothing and only
   reads issues: GitHub's, and the project's issues in Alcora, which the step
   lets it search with `alcora issues` (tickets imported from elsewhere, such
   as Jira, included). A duplicate is pointed to the original, labelled
   `duplicate`, and moves to **No action needed**; it goes no further.
4. **Kind of issue?** classifies the rest as a bug, a security
   vulnerability, a performance problem, a documentation change, a feature or
   enhancement, or a question, and labels them `bug`, `performance`,
   `documentation`, `enhancement` or `question`, taking off the others, so an
   issue classified again keeps only its latest kind's: one step, **Label
   kind**, adds the kind's label (`map` turns `docs` and `feature` into
   `documentation` and `enhancement`) and removes the rest, as a label in
   both its lists is added. A security report is made confidential (**Make
   confidential**, a Set issue fields step): only admins and the members
   allowed to see confidential issues see it in Alcora, and its fix's pull
   request says nothing of it. An issue that already has a kind, set by
   whoever added it (an import, a Create issue step or the New issue form),
   keeps it: **Kind of issue?** takes it as its preset and doesn't ask the
   model.
5. **Reproduce** triages every kind with the Issue triage agent template
   and skill, in a
   sandbox with the repository set up (from the project's snapshot when it is
   current), which saves its report as it ends and keeps its output files
   however it ends. It tries to reproduce
   a bug, a security report or a performance problem (a performance problem
   with a test that measures how its cost grows), and tells a documentation
   change, a feature, a question, a duplicate or spam from a bug. A feature
   it scopes in the code: what to build, the approach, its size by the
   evidence, the open questions, risks and fit, its proposal. What a feature
   leaves open for a maintainer, it asks before it reports (from 7.2.0):
   questions with options and its recommendation, answered on the issue's
   page, the run's, or from the Inbox's Questions. The issue stays in
   Triaging while it waits, its sandbox saved and stopped; an answer wakes the
   agent in the same session, and it scopes the feature with the answers, so
   Ready to implement? sees them settled. Nobody answering in 3 days stops the
   step (**If nobody answers its question in**), and the run's end moves the
   issue to **Needs maintainer response**: nothing is built on a guess.
   **Attach the reproduction** attaches its `triage-report.json`, and its
   `repro.patch` when it made one (an empty file isn't attached), to the
   issue, kept in Alcora and never sent to GitHub, for the fix to start
   from. **Set kind** keeps a member's answer to
   **Kind of issue?** again (its `answered` output), whatever kind the
   issue had; otherwise the kind it found, or **Kind of issue?**'s when it
   found none, for an issue with no kind, as one that has a kind keeps it,
   even one a person set as the run went. **Set severity** keeps a security
   report's severity, unless it came with one.
6. **Who reported it** (a Repository user step) looks the reporter up: a
   member of the project, who reported it in Alcora, or their permission on
   the repository. An issue one of the project's own workflows opened and
   keeps in Alcora, such as a follow-up Dispatch follow-ups opened, has no
   one to look up: it is
   the project's own request, and so a maintainer's (`trigger.issue.author_kind`,
   from 7.5.0). **Ready to implement?** judges a feature, with Clef, from
   the issue, who reported it, and triage's proposal, size, its evidence and
   open questions, and what a maintainer answered when triage asked them
   (the step's `answers`, read from Alcora's record of the asks, from 7.5.0),
   which is decided. Its question is
   the project's policy, the package's **Feature policy**: make it stricter
   or looser on the step, such as "only small features" or "nothing that
   touches authentication". By default it is ready only when the behaviour
   is clear, it adds no public API, configuration or dependency the issue
   didn't ask for, it breaks nothing existing users rely on unless a
   maintainer asked for that change, and nothing in its fit argues against
   it, a medium size or two parts (a stack of pull requests) too. It judges
   triage's open questions rather than counting them: one the issue already
   answers, one about whether to build it, or one that only names a risk or
   a trade-off isn't open. A maintainer (a member of the project, or someone
   with write, maintain or admin permission on the repository) has decided
   what they ask for, so whether to build it, and the change to existing
   behaviour they asked for, aren't reasons to wait, and their request is
   never `not_a_fit`; anyone else's change to what existing users get waits
   for a maintainer. From 7.1.0; a project that set its own **Feature
   policy** keeps it. It answers `too_large` only with a
   concrete large marker in the evidence (a new subsystem, a data migration,
   meaning data already stored rewritten or backfilled or a saved format
   that code already deployed can't read, not a new field, column or table
   that starts empty, from 7.3.0, or three or more parts that each stand
   alone), never for the size or a long
   issue alone, and ready when unsure between the two, since implementing is
   where a change that turns out bigger stops or asks; unsure about the
   behaviour, `needs_decision`. Before any of that it asks whether the request
   still applies, and answers `outdated` when it doesn't (see above).
   A documentation change isn't judged.
7. The issue moves by the verdict, each move **only from Triaging**, so a
   person's move while it runs stands, and the moves to Needs implementing only
   once **Set kind** has run, as Implement triaged issues starts by the kind:

   | Verdict                                      | Then                                                                                                 |
   | -------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
   | Reproduced, inconclusive                     | A reply, then **Needs implementing**                                                                 |
   | Documentation change                         | **Needs implementing**                                                                               |
   | Feature, ready                               | A reply that a draft change comes, then **Needs implementing**                                       |
   | Feature, needs a decision or several changes | A reply for a maintainer, **Needs maintainer response**, noted why, then **Implement it?** asks them |
   | Feature, not a fit                           | A reply, then **No action needed** (closed as not planned)                                           |
   | Feature, outdated                            | A reply, then **No action needed** (closed as not planned)                                           |
   | Question                                     | A reply, then **Needs maintainer response**                                                          |
   | Needs more information                       | A reply, then **Waiting on the reporter**                                                            |
   | Couldn't reproduce, already fixed            | A reply, then **Closed** (closed as completed)                                                       |
   | Not a bug or feature                         | A reply, then **No action needed**                                                                   |
   | Duplicate                                    | A reply pointing to the original, then **No action needed**                                          |
   | Spam                                         | The spam reply, then **No action needed**                                                            |

   No action needed and Closed are Closed states, so moving there closes the
   issue, on GitHub too. One that needs more information loses its `bug`
   label, and so does one that is not a bug or feature.

When it needs more information, it keeps the
sandbox it tried in, with the agent's session, so the next triage wakes it
where it left off: the agent reads what was said since, and the note of the
move back to New, and tries its reproduction again. Any other verdict lets
the sandbox go, and the next triage starts again from the repository.

A feature's replies say what triage understood it to ask for. A ready one
says an agent will open a draft change for it. One that needs a decision
still, or looks like several changes, shares a reply, "waiting for a
maintainer", with what to decide first or the parts it splits into, worded
about its scope. One that is not a fit says why and closes, inviting the
reporter to reply with the problem it solves and why it belongs in the
project; one that is outdated says what replaced it or where it stands and
closes, pointing to a new issue for any part still missing. Each folds the
proposal under it, and the move to Needs maintainer response notes Ready to
implement?'s answer with the open questions or the parts.

A feature Ready to implement? found needs a decision, or looks like several
changes, is asked about: once it
moved to Needs maintainer response (not when a person moved it elsewhere
while it ran), it takes off `triage: in progress` (**Out of triage**), and
**Implement it?**, an Ask a person step, asks the maintainers on the issue's
page, the run's and the Inbox's Questions whether to implement it as triage
proposed, with its size, its parts and what is left to decide (from 7.5.0;
before, nothing asked, and a maintainer had to reply). **Implement it**
moves the issue to Needs implementing, only from Needs maintainer response,
so a person's move meanwhile stands, noting who chose it and their note,
which the change reads, and a stack of changes for one in parts; once it
moved, the reply says a draft change comes. **Leave it with me**, or nobody
answering in 3 days, leaves it with them: to reply, move the issue, or
reclassify Ready to implement? as ready from the issue's triage page. The
run waits for the answer, so it can't be reclassified until then; moving the issue back to New triages it again, cancelling it.

On a confidential issue the replies keep the details to the triage report:
a reproduced bug's reply says only that it was reproduced, and the others
leave out the details for maintainers.

The workflow keeps one comment on the issue, wherever the issue is kept. The
reply leads with what the reporter needs to know, and folds the details for
maintainers under it: the cause, where to look (linked at the triaged
commit), the reproduction and its test, and what the clean re-run printed,
or a feature's proposal.
Triaging the issue again edits the comment when the outcome is the same,
which notifies no one; when the outcome, the questions, or the note of the
move back to New change, it posts a new comment and folds the earlier one.

When a classifier gets an issue wrong, a member reclassifies it from the
issue's triage page: the run goes again from that step with their answer,
wherever the issue is, so a security report taken for a bug is made
confidential and reproduced again.

Installs the `alcora/issue-duplicates` and `alcora/issue-triage` agent
templates, the `alcora/issue-duplicates-skill` and `alcora/issue-triage-skill`
skills, which their steps take as their main skills, and `alcora/classify`. Pair it with Issue triage, on a reply, so a reply to an
issue it left waiting triages it again; Implement triaged issues, to open a
change for each issue it moves to Needs implementing; and Address PR activity,
to take each change through its reviews.

From 8.1.0 each step's main skill is a setting, **Triage skill** and
**Duplicates skill**: set one to a skill of the project's own to run the step
with that in its place, or to None.

From 8.0.0 its sandbox steps run the agent templates Issue duplicates 3.x and
Issue triage 3.x, each with its skill as its main skill, and their agents
report with `report_result`; their outputs and branches are those of the 2.x
skills, so the workflow's other steps are as in 7.5.0.

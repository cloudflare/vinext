# Address PR review

vinext's own copy of Alcora's **Review fixes** (`alcora/review-fixes`), which
it replaces: its reviewers are vinext's, BigBonk and Clanky, and it asks
BigBonk for each head's review itself (below), as Fix triaged bugs doesn't. Alcora takes it
from this repository as a registry source (**Settings → Registry sources**:
`https://github.com/cloudflare/vinext`, folder `.alcora`), and a workflow
installed from `alcora/review-fixes` offers to move to it on its page,
keeping its runs and history. Raise `version` in `alcora.json` to release a
change.

Takes a fix's draft pull request, such as one **Fix triaged bugs** opened,
to the point where a maintainer only has to review it. Every review or comment
on it, its checks finishing, and a conflict with the branch it goes into, is a
round in the sandbox that wrote the fix.
The issue keeps its **fix: in review** label, which Fix triaged bugs gives
it once the pull request is open, while rounds go on, until the fix is ready,
when **fix: ready** takes its place, or stalls. A fix that goes back in
review, such as a ready fix a review has findings on, is **fix: in review**
again. The steps also take off **fix: in progress**, which earlier versions
kept on through the review. The labels and the comment go
wherever the issue is kept: on GitHub, or in Alcora. On a confidential issue
the comment says a fix is ready without linking its pull request.

## The issue's state

The issue's state follows the fix. Once its whole stack is ready, **Change
ready** moves the issue to Change ready, from Change in review, or from
Change stalled when an approval makes a stalled fix ready. A later round
that goes back to work, with the fix **Back in review** or **Awaiting
approval**, moves it back to Change in review (**Change in review**, only from
Change ready and Change stalled). When the fix stalls, **Change stalled**
moves it there from Change in review or Change ready. When someone closes
one of its pull requests without merging it (**Closed without merging**, a
GitHub event trigger that takes only tracked pull requests), a second
**Change stalled** moves it there from the same states, with a note that
says which pull request; the workflow's own close, after a round, stalls it as
above. Each moves only from the states named, so a person's move stands.

A person who moves the issue back from Change stalled to Change in review
(**Moved back to Change in review**, an Issue state changed trigger that
takes only a person's moves) puts its open pull requests in review again
(**In review again**), and **Start a round**, a Replay checks step, replays
their heads' checks: a round starts on them as though they had just finished,
which works on checks that failed, or, once they pass, sees whether the fix
is ready. When it starts none and none will, because the checks are still
running on a head they passed on before, or the run limits refused the
round, the fix stalls again (**Stalled**), and the issue goes back to Change
stalled, to be moved back once a round can start.

Fix triaged bugs moves the issue to Change in review once its pull request
is open: with Fix triaged issues, which doesn't, the issue never reaches the
states these steps move it from. It needs an Alcora with issue states: the
Set issue state step, the Issue state changed trigger, Replay checks, and
GitHub event triggers that take only tracked pull requests.

Its triggers take the tracked pull requests of every workflow by default:
those a sandbox step opened and kept its sandbox for. **Pull requests opened
by** on each picks the workflows whose pull requests they take, such as Fix
triaged bugs alone.

## Asking BigBonk

**BigBonk not asked about the head?** BigBonk only reviews when asked. When
the checks pass on a head none of the workflow's BigBonk steps has asked about
since it moved, the fix hasn't stalled, and GitHub doesn't say it conflicts
with its base, **Ask BigBonk** asks it
(`/bigbonk review for issues`) for that exact head. That is how a new fix gets
its first review, and a head someone else pushed gets one too. A fix whose
checks fail is fixed first (below), and BigBonk is asked about the push.

Clanky isn't asked here: it reviews a push by itself, or says it waits to be
asked, and is asked then (below).

## An assigned fix

Assigning the issue or its pull request hands the fix to a person. Each of
the four triggers lets a round through only while neither the issue nor any
open pull request of its stack has an assignee, as they are when the round
starts: **Nobody assigned?** after a review or comment, and the same
conditions in **On the head, nobody assigned?** after checks, **Still
conflicts, nobody assigned?** after a conflict and **Still in review, nobody
assigned?** after BigBonk says nothing. The rounds of a stack
push to every branch of it, so assigning any one of its pull requests takes
over the whole stack. A round on an assigned fix does nothing, and BigBonk is
neither asked nor asked again. Unassigning them lets the next round go on. It
needs an Alcora that gives `trigger.issue.assignees` and
`trigger.pull_request.stack_assignees`.

## When BigBonk says nothing

**BigBonk didn't answer** (a No reply trigger) starts a round when BigBonk
has posted nothing on the pull request for 15 minutes since the workflow last
asked it, by any of its **Ask BigBonk** steps or **Ask BigBonk again**. BigBonk
can go quiet without a word: a run that times out edits the comment it posted
when it last timed out, rather than posting another, and a run that never
starts, or is cancelled, says nothing at all. No GitHub event comes of either,
so Alcora looks for the silence itself, every five minutes, from what it
recorded of the pull request. Each ask starts one round at most, and none
starts while another round of the workflow is queued or running for the pull
request.

**Still unanswered?** BigBonk may have answered while the round waited for
the one ahead, and **Still in review, nobody assigned?** leaves a fix alone
once it is ready, stalled or assigned. Then BigBonk is asked again, as when it
says it timed out, within the same cap of 2 times since the head last moved
(**Asked again fewer than 2 times?**). After that, the fix stalls.

## A review or a comment

Each review or comment on the pull request starts a round, one at a time for
the pull request, and every step of it is in the graph:

1. **Who posted it** looks the author up, and **Reviewer?** lets through
   BigBonk (`ask-bonk[bot]`), Clanky (`clanky-the-clanker[bot]`) and anyone
   who may write to the repository. Anyone else's comment does nothing.
2. **Approved, nothing to address?** A GitHub approval that says nothing
   else is an approval. Anything with text or inline comments, an approval's
   included, goes to **What did they say?**, which sorts it: an approval,
   findings (questions included), or not a review at all.
3. **An approval.** **Record approval** records that the author approved the
   commit they reviewed. **Check review state** then tests the approvals of
   the head as it is now: by default anyone's is enough; list reviewers in
   **Who has to approve it** to need each of them. Once it holds and **Checks
   pass, no conflict?** too, the pull request is **Ready for review** and the
   fix is **Fix ready**: its checks passed, and GitHub doesn't say it
   conflicts with its base. Once **Whole stack ready?** holds, the issue gets one comment
   saying a fix is ready, and **Label it ready** labels it **fix: ready**.
   Until then, **Awaiting approval** notes who is missing.
4. **Findings.** **Was it ready?** A fix that was **Fix ready** is no longer:
   **Fixing again** puts it back in review, and **Label it in review** labels
   the issue **fix: in review** in place of **fix: ready**, before any work
   starts. **Address it** continues the sandbox and agent that wrote the
   fix. The review may be of an earlier commit than the head (rounds queue),
   so the agent is told both, and answers what still applies. Its answers go
   in the review's threads (**Reply in threads**). If it left an inline
   comment without an answer, **Answer the rest** asks it for just those,
   without pushing; left again, the fix stalls. Then the fix is **Back in
   review**, and the reviewer is asked again. Each reviewer's answer goes to
   that reviewer alone:
   - **BigBonk's review?** BigBonk is asked again, with the agent's answer in
     the same comment.
   - **Ask BigBonk about the push?** Anyone else's round that pushed has
     BigBonk review the new head. **Anything to answer?** posts the agent's
     answer to the reviewer first (**Answer them**), then the `/bigbonk`
     comment, on its own.
   - **Ask Clanky?** Each push gets Clanky's review, or its word that it
     waits to be asked (below), so it is asked (`clanky review`, with the
     answer) only when nothing was pushed.
   - **Ask them again?** A person gets a GitHub review request (**Request a
     review**), and the agent's answer as a comment when nothing was pushed.
5. **Not a review.**
   - **BigBonk timed out?** BigBonk is asked again for the head.
   - **BigBonk cancelled?** A later comment replaced BigBonk's request.
     **Asked BigBonk since?** When the workflow's latest comment asked BigBonk,
     that newer request is the one running, and nothing is done; otherwise
     BigBonk is asked again.
   - **Clanky waits to be asked?** Clanky doesn't review a bot's pull request
     by itself, and says to comment `clanky review`: the workflow does.
   - Each is asked again at most 2 times since the head last moved
     (`trigger.pull_request.posted.<step id>` of **Ask BigBonk again** and
     **Ask Clanky again**), BigBonk's counting the times it said nothing
     (above); after that, the fix stalls.
   - Anything else from a bot, such as an error or a missing permission ("User
     … does not have write permissions"), stalls the fix for a person to see
     why. A person's comment that isn't a review, such as thanks, does
     nothing: nothing ever waits on a person.

Each inline comment gets its answer in its own thread: the agent says what it
did about it, and whether to resolve the thread. It resolves the ones it
fixed, and leaves open the ones it declined or put off, for the reviewer to
weigh. The replies go before the next request for a review, since a later
comment would replace a BigBonk request that is still waiting. Findings in a
review's own text are answered in a comment to the reviewer, before BigBonk
is asked.

## A stack

The agent may fix an issue with a stack of pull requests, each into the
branch of the one before it. Each is reviewed and made ready on its own, and
they merge from the bottom up. The stack shares the one sandbox, so its
rounds go one at a time, and 50 rounds is for the whole stack. Each round's
agent is told the stack, with every open branch checked out at its head. A
finding about code a lower pull request added is fixed on that one's branch,
and merged up into each branch above it, which the agent pushes; it never
force-pushes. **Whole stack ready?** holds once every open pull request of
the stack is **Fix ready**, so the issue hears of the fix once, for the whole
stack. A fix of one pull request is a stack of one.

## Checks

Checks finishing on the head start a round too. When they failed, a fix
that was ready goes back in review first, as after a review's findings
(**Was it ready?**), and **Address it** works on them as on a review, and BigBonk is asked to review what it
pushed. When the agent finds every failure was a flake or the
infrastructure's, it pushes nothing, and **Re-run them** re-runs the failed
jobs of the GitHub Actions workflows that failed, each at most twice; when
they finish, the checks start the next round as before. That needs the App's
**Actions: read and write** permission. When they passed, **Check review
state** decides as it does after an approval.

## A conflict

A pull request that no longer merges into its base starts a round too
(**Conflicts with its base**, a Pull request conflict trigger), once for its
stack, on the lowest of its pull requests that conflict. GitHub sends no
event for a conflict, so Alcora finds it: a push to the base that changes a
file the pull request changes has Alcora ask GitHub, within about ten
minutes, once no round for the stack is queued or running. **Still conflicts,
nobody assigned?** lets the round through unless an earlier round merged the
base in while it waited, or someone took the fix over. A fix that was ready
goes back in review first (**Was it ready?**). **Address it** merges the base
into the branch, resolves the conflicts so that the base's changes and the
fix both hold, merges up into each branch above it in the stack, and pushes;
it never rebases or force-pushes. The fix is then **Back in review**, nobody
is answered, and BigBonk is asked to review what it pushed. A conflict the
agent can't resolve leaves the fix stalled, for a person.

**Conflict, nothing to merge?** When the round finds every branch merges
already, such as when someone resolved the conflict while it waited, nothing
was pushed and the head is the one its reviews and checks were for: **Check
review state** decides again, so a fix that was ready is ready again.

A pull request that conflicts is never made **Ready for review**, and BigBonk
isn't asked about a head that conflicts: both wait for the round that
resolves it. It needs an Alcora that has the Pull request conflict trigger
and gives `trigger.pull_request.mergeable`.

## Fixed already, or not wanted

A round may find that the bug is fixed on the pull request's base already,
by another change: the agent checks that the reproduction passes there
without its fix, pushes nothing, and answers that it was superseded. Or the
maintainers, asked, may decide the pull request should close without
merging. Either way **Say why it closes** tells the pull request why, and
**Close it** closes it, with no one asked to review again. When it was
superseded (**Fixed on its base?**), **Say it was fixed** tells the issue
what fixed it, and **Close the issue** closes it as completed; otherwise the
issue stays open. In a stack, the agent asks a person instead, unless the
pull request is the only one of its stack still open. It needs
`alcora/issue-fix` 2.8.0 or later, whose rounds can answer `superseded` and
`close`.

An approval is only ever for the commit it was given on. After anyone pushes,
the earlier approvals no longer count, and a fix that was ready goes back to
in review. Clanky reviews the push, by itself or when it says to ask it;
BigBonk is asked once the checks pass on it (above).

A round that needs a person, failed checks the agent finds nothing to change
for, flaky checks that have been re-run twice already, or 50 rounds without
settling stall the fix too, and the issue moves to Change stalled. When the
agent stops to ask the maintainers questions, the run waits under
**Questions** at the top of the Inbox until a member answers, and the issue
stays where it is.

Between rounds the sandbox is saved and stopped, so nothing runs while it
waits.

Installs `alcora/issue-fix`, `alcora/github-user` and `alcora/classify`. Set
**Guidance** to the project's rules for fixing, as for Fix triaged bugs, such
as `.agents/skills/fix/references/rules.md`.

## What it expects of the reviewers

- Who may review is **Reviewer?**: change it to take other bots, or only some
  people. Who has to approve is **Who has to approve it**.
- BigBonk's workflow has to run for a comment from the project's Alcora App.
  One that skips comments from bots, or from authors who are not members,
  never starts, and one that answers that the App may not ask stalls the fix.
- Clanky reviews a pull request on each push, or, for one a bot opened, says
  to comment `clanky review`, which the workflow does.
- A project without checks on its pull requests never has them pass, so
  BigBonk is only asked after a review, and its pull requests stay drafts.

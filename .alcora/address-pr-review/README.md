# Address PR review

vinext's own copy of Alcora's **Review fixes** (`alcora/review-fixes`), which
it replaces: its reviewers are vinext's, BigBonk and Clanky, and it asks
BigBonk for each head's review itself (below), as Implement triaged issues doesn't. Alcora takes it
from this repository as a registry source (**Settings → Registry sources**:
`https://github.com/cloudflare/vinext`, folder `.alcora`), and a workflow
installed from `alcora/review-fixes` offers to move to it on its page,
keeping its runs and history. Raise `version` in `alcora.json` to release a
change.

Takes a change's draft pull request, such as one **Implement triaged issues**
opened,
to the point where a maintainer only has to review it. Every review or comment
on it, its checks finishing, and a conflict with the branch it goes into, is a
round in the sandbox that wrote the change.
Where the change stands is the issue's state (below): it sets no state of the
pull request's own, and puts no labels on the issue. The comment goes
wherever the issue is kept: on GitHub, or in Alcora. On a confidential issue
the comment says a change is ready without linking its pull request.

## The issue's state

The issue's state is where the change stands, and Set issue state steps move
it. Once its whole stack is ready, **Change ready** moves the issue to Change
ready, from Change in review, or from Change stalled when an approval makes a
stalled change ready. A round that goes back to work on a ready change, after
findings, failed checks or a conflict, moves it back to Change in review
before any work starts (**Working on it again**, only from Change ready), and
**Back to a draft** converts its pull request to a draft, which it stays
until its own round makes it **Ready for review** again; so does **Awaiting
approval** move it, when the head a ready change had approved has moved on.
**Back in review**, after a round that changed or answered something, moves
it back from Change ready.

A stall is its pull request's, and the issue's state says it. When the change
stalls, a **Stalled** step, a Mark pull request stalled step, marks the pull
request stalled, with a note that says why, and **Change stalled**, one Set issue state
step after all four, moves the issue there from Change in review or Change ready,
with that note. Every round that goes back to work takes its own pull
request's stall off before the agent starts (**Not stalled**), and so do an
approval (**Not stalled**, after **Record approval**) and a pull request that
is ready (**Not stalled**, after **Ready for review**). Each of those steps
says whether any open pull request of the issue is still stalled (its
`issue_stalled` output), and
**None stalled?** passes when none is, and **Change in review** moves the issue
back from Change stalled. The round's has its own pair, so that the issue moves
before the agent starts; the approval and the ready pull request share one. So in a stack, the issue stays in Change stalled
while any of its pull requests is stalled, whichever pull request's round
finishes. The workflow's own close of a pull request the maintainers decided
against moves the issue to Change stalled itself (**Change stalled**). When
someone closes one of its pull requests without merging it (**Closed without
merging**, a Pull request trigger that takes only tracked pull requests),
another **Change stalled** moves it there from the same states, with a note
that says which pull request. Each moves only from the states named; the
conditions below read the issue's state as the round started (`trigger.issue.state`).

A person who moves the issue out of Change stalled takes its pull requests'
stalls off. One who moves it back from Change stalled to Change in review
(**Moved back to Change in review**, an Issue state changed trigger that
takes only a person's moves) has **Start a round**, a Replay checks step, replay
their heads' checks: a round starts on them as though they had just finished,
which works on checks that failed, or, once they pass, sees whether the change
is ready. When it starts none and none will, because the checks are still
running on a head they passed on before, or the run limits refused the
round, the change stalls again (**Stalled**), and the issue goes back to Change
stalled, to be moved back once a round can start.

Implement triaged issues moves the issue to Change in review once its pull request
is open: without it, the issue never reaches the states these steps move it
from. It needs an Alcora with issue states and the pull request steps: the
Set issue state step, the Issue state changed trigger, Replay checks, Record
approval and Mark pull request stalled, `trigger.issue.state`, a Check
approvals step that says whether the rest of the stack is ready, and Pull request
triggers that take only tracked pull requests.

Its triggers take the tracked pull requests of every workflow by default:
those a sandbox step opened and kept its sandbox for. **Pull requests opened
by** on each picks the workflows whose pull requests they take, such as
Implement triaged issues alone.

## Asking BigBonk

**BigBonk not asked about the head?** BigBonk only reviews when asked. When
the checks pass on a head none of the workflow's BigBonk steps has asked
about since it moved, the issue isn't in Change stalled, and GitHub doesn't
say it conflicts with its base, **Ask BigBonk** asks it (`/bigbonk review for
issues`) for that exact head. That is how a new change gets
its first review, and a head someone else pushed gets one too. A change whose
checks fail is fixed first (below), and BigBonk is asked about the push.

**Handed back?** A round that **Start a round** replayed after a person
moved the change back (`trigger.checks.replayed`) asks BigBonk again (**Ask
BigBonk**), when the head still needs an approval, the issue is in Change in
review, it doesn't conflict, and nobody is assigned, even about a head
BigBonk was asked about before: moving the change back asks for another try,
as after BigBonk timed out twice. **BigBonk not asked about the head?**
leaves those rounds to it, so BigBonk is asked once.

Clanky isn't asked here: it reviews a push by itself, or says it waits to be
asked, and is asked then (below).

## An assigned change

Assigning the issue or its pull request hands the change to a person. Each of
the four triggers lets a round through only while neither the issue nor any
open pull request of its stack has an assignee, as they are when the round
starts: **Nobody assigned?** after a review or comment, and the same
conditions in **On the head, nobody assigned?** after checks, **Still
conflicts, nobody assigned?** after a conflict and **Still in review, nobody
assigned?** after BigBonk says nothing. The rounds of a stack
push to every branch of it, so assigning any one of its pull requests takes
over the whole stack. A round on an assigned change does nothing, and BigBonk is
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
the one ahead, and **Still in review, nobody assigned?** leaves a change alone
once its issue is out of Change in review (ready, stalled, or moved by a
person) or it is assigned. Then BigBonk is asked again, as when it
says it timed out, within the same cap of 2 times since the head last moved
(**Asked again fewer than 2 times?**). After that, the change stalls.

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
   commit they reviewed, and **Not stalled** takes a stall off the pull request.
   **Check review state** then tests the approvals of
   the head as it is now: by default anyone's is enough; list reviewers in
   **Who has to approve it** to need each of them. Once it holds and **Checks
   pass, no conflict?** too, the pull request is **Ready for review**: its
   checks passed, and GitHub doesn't say it conflicts with its base, and its
   stall comes off (**Not stalled**). Until the rest of its stack is ready, the
   issue comes out of Change stalled once none of its pull requests is
   (**None stalled?**, then **Change in review**). Once
   **Whole stack ready?** holds (Check review state's `stack_ready`), the
   issue gets one comment saying a change is ready, and moves to Change ready.
   Until the head is approved, **Awaiting approval** notes who is missing.
4. **Findings.** A change that was ready is no longer: **Working on it again** moves
   the issue back to Change in review before any work starts, and **Back to
   a draft** converts the pull request to a draft (one already a draft stays
   one). **Not stalled** takes a stall off it, and **Address it** continues
   the sandbox and agent that wrote the change.
   The review may be of an earlier commit than the head (rounds queue), so
   the agent is told both, and answers what still applies. Its answers go
   in the review's threads (**Reply in threads**). If it left an inline
   comment without an answer, **Answer the rest** asks it for just those,
   without pushing; left again, the change stalls. Then the change is **Back in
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
     (above); after that, the change stalls.
   - Anything else from a bot, such as an error or a missing permission ("User
     … does not have write permissions"), stalls the change for a person to see
     why. A person's comment that isn't a review, such as thanks, does
     nothing: nothing ever waits on a person.

Each inline comment gets its answer in its own thread: the agent says what it
did about it, and whether to resolve the thread. It resolves the ones it
answered (fixed, declined or put off, each with its reason), and leaves open
only the ones that wait on a person. The replies go before the next request for a review, since a later
comment would replace a BigBonk request that is still waiting. Findings in a
review's own text are answered in a comment to the reviewer, before BigBonk
is asked.

## A stack

The agent may implement an issue as a stack of pull requests, each into the
branch of the one before it. Each is reviewed and made ready on its own, and
they merge from the bottom up. The stack shares the one sandbox, so its
rounds go one at a time, and 50 rounds is for the whole stack. Each round's
agent is told the stack, with every open branch checked out at its head. A
finding about code a lower pull request added is fixed on that one's branch,
and merged up into each branch above it, which the agent pushes; it never
force-pushes. **Whole stack ready?** holds once every other open pull
request of the stack is ready for review, with its checks passing on its head
and its approvals of its head, so the issue hears of the change once, for the
whole stack. A change of one pull request is a stack of one. A pull request a
round took up findings, failed checks or a conflict on is a draft until its
own round makes it ready again (**Back to a draft**), so it holds the stack
up however it was approved before.

## Checks

Checks finishing on the head start a round too. When they failed, a change
that was ready goes back in review first, as after a review's findings
(**Working on it again**, **Back to a draft**), and **Address it** works on them
as on a review, and BigBonk is asked to review what it pushed. When the
agent finds every failure was a flake or the infrastructure's, it pushes
nothing, and **Re-run them** re-runs the failed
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
base in while it waited, or someone took the change over. A change that was ready
goes back in review first (**Working on it again**). **Address it** merges the base
into the branch, resolves the conflicts so that the base's changes and the
change both hold, merges up into each branch above it in the stack, and pushes;
it never rebases or force-pushes. The change is then **Back in review**, nobody
is answered, and BigBonk is asked to review what it pushed. A conflict the
agent can't resolve leaves the change stalled, for a person.

**Conflict, nothing to merge?** When the round finds every branch merges
already, such as when someone resolved the conflict while it waited, nothing
was pushed and the head is the one its reviews and checks were for: **Check
review state** decides again, so a change that was ready is ready again.

A pull request that conflicts is never made **Ready for review**, and BigBonk
isn't asked about a head that conflicts: both wait for the round that
resolves it. It needs an Alcora that has the Pull request conflict trigger
and gives `trigger.pull_request.mergeable`.

## Done already, or not wanted

A round may find that what the pull request does is on its base already, by
another change: for a bug, the agent checks that the reproduction passes there
without its change; for anything else, that the base does what the issue asks.
It pushes nothing, and answers that it was superseded. Or the
maintainers, asked, may decide the pull request should close without
merging. Either way **Say why it closes** tells the pull request why, and
**Close it** closes it, with no one asked to review again. When it was
superseded (**Done on its base?**), **Say it was done** tells the issue
what did it, and **Close the issue** closes it as completed; otherwise the
issue stays open, in Change stalled (**Change stalled**), for a person to
decide what comes next. In a stack, the agent asks a person instead, unless the
pull request is the only one of its stack still open. It needs
`alcora/implement-change` 2.0.0 or later, whose rounds can answer `superseded` and
`close`.

An approval is only ever for the commit it was given on. After anyone pushes,
the earlier approvals no longer count, and a change that was ready goes back in
review at its next round. Clanky reviews the push, by itself or when it says
to ask it; BigBonk is asked once the checks pass on it (above).

A round that needs a person, failed checks the agent finds nothing to change
for, flaky checks that have been re-run twice already, or 50 rounds without
settling stall the change too: its pull request is marked stalled, and the
issue moves to Change stalled. When the
agent stops to ask the maintainers questions, the run waits under
**Questions** at the top of the Inbox until a member answers, and the issue
stays where it is.

Between rounds the sandbox is saved and stopped, so nothing runs while it
waits.

Installs the `alcora/implement-change` agent template, `alcora/repository-user`
and `alcora/classify`. Each round's main skill is `local/implement-change`,
this repository's own `.agents/skills/implement-change`: a fork of Alcora's
Implement change skill with Vinext's fix rules built in. It has to be turned
on in the project before this workflow installs (**Repository packages**
finds it), since a workflow's install never fetches a skill from a
repository by itself. **Guidance** stays empty: the skill holds the rules.
**Main skill** is a setting for every round (Address it, Answer the rest and
Address the merge judge's concerns): set it to another of the project's own
skills to run each round with that in its place, or to None, as for Implement
triaged issues.

## When the merge judge sends it back

**Merge ready fix** judges a ready change before it merges. When its judges
find concerns the change's author could fix themselves (a parity gap at
another site, a test built from strings, an assertion changed with no reason
in the fix), it lists them in one comment on the change's first pull request
and moves the issue from Change ready back to Change in review, with a note
that starts "Merge judge:" and links that comment.

**Merge judge sent it back**, an Issue state changed trigger, takes only that
move: from Change ready to Change in review, made by a workflow (a run's own
moves never start its own workflow, so this workflow's own moves don't), and
**Sent back by the merge judge, with its pull requests?** checks the note's
start. **Read who has the change** (Check merge state) and **Nobody assigned,
still in Change in review, not confidential?** stop it when a person took the
change over, moved its issue on, or made it confidential.

**Address the merge judge's concerns** continues the change's sandbox, on the
change's current pull requests: those **Read who has the change** just read,
not the ones the move named, starting with the first. Its prompt names the comment by the
note's link, and tells the agent to read only that comment (the step can
read the repository's pull requests for it), and only if
`alcora-dev[bot]` wrote it: no one else's comment becomes its task. It
addresses only the concerns listed for the change's author, leaving those
under "For a person". It checks each against the code, and against Next.js
canary (`.nextjs-ref`) where the behaviour has a Next.js counterpart, then
fixes it or declines it with evidence (canary's, or the repository's for
vinext's own behaviour) or an accepted deviation from AGENTS.md. **Post the answer** puts its reply on the pull request it
continued, where the judges read it next time.

- **It pushed:** the checks run on the new head, BigBonk is asked about it
  (above), and once its reviews approve it, the change is ready again and
  Merge ready fix judges it again.
- **It changed nothing:** after **Post the answer** has posted its reply,
  these steps run in turn:
  1. **Check merge state again** and **Still nobody assigned, in Change in
     review, not confidential?** read who has the change again (the sandbox
     may have waited days on a question), and check that its pull requests
     are the same, at the same heads, as before it ran.
  2. **Check review state** and **Whole stack approved at its heads?** make
     sure its reviews still approve the head of the pull request it
     continued and the rest of that one's stack. A push meanwhile needs
     review first. A separate pull request beside it isn't checked, as for
     Address PR review's own move to Change ready.
  3. **Answered without a change: Change ready** moves the issue back to
     Change ready, and Merge ready fix judges it again with the reply in
     front of it.

  An empty reply goes to **Changed nothing and answered nothing?** instead,
  and stalls for a person, so the judges never read the change without an
  answer. A concern sent back once and answered is never sent back again,
  and Merge ready fix sends a change back at most three times: if the judges still
  hold it, the change waits for a maintainer.

- **It needs a person,** or anything else: **Stalled** marks the pull
  requests stalled, and the issue moves to Change stalled.

## What it expects of the reviewers

- Who may review is **Reviewer?**: change it to take other bots, or only some
  people. Who has to approve is **Who has to approve it**.
- BigBonk's workflow has to run for a comment from the project's Alcora App.
  One that skips comments from bots, or from authors who are not members,
  never starts, and one that answers that the App may not ask stalls the change.
- Clanky reviews a pull request on each push, or, for one a bot opened, says
  to comment `clanky review`, which the workflow does.
- A project without checks on its pull requests never has them pass, so
  BigBonk is only asked after a review, and its pull requests stay drafts.

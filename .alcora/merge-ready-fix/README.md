# Merge ready fix

Takes a change that **Address PR review** made ready, so its issue reached
**Change ready**, and merges it when it is the kind of change that needs no
person: a parity fix, a bug fix, or tests and docs, kept to its issue, proved
by a test, with nothing a maintainer would want to see first. Concerns the
change's own author could fix go back to **Address PR review** to fix.
For anything else the judges leave to a maintainer, it asks a maintainer
whether to merge it. Where in the code a change is doesn't decide it. Its kind and scope do, along with a few facts no
judge can make safe.

Every decision is a question (an If) on the canvas. Each asks about a fact
from an official step, from **Count changes by path**, or from an answer of
**Merge judge** (`vinext/merge-judge`), which runs twice side by side, with
two lenses: one goes deepest on parity with Next.js canary, the other on
scope and concerns. A question that asks the judges holds unless both answer
the way that needs no person, so where they disagree, the change is held. It
posts one thing: the comment that sends fixable concerns back (step 11),
and it asks a maintainer two questions: whether to merge a change the judges left to
a maintainer (step 11), and whether to merge one over the size limit (step
12). A change it doesn't merge stops at the question that held it, or at
the maintainer's answer, and its run shows that question and both judges'
reports. To see what it would merge without merging
anything, run it in **Simulate**.

It works with one pull request, a stack, or several side by side: each
question about the pull requests is asked of every one of them.

It needs:

- an Alcora with **Check merge state** (`pulls.mergeable`) that reads who
  is assigned, the issue's state and whether it is confidential (its
  `issue` output and each pull request's `assignees`), and where the change
  ends up (`into`), **Merge changes** (`pulls.merge`), If conditions
  over lists (`each`, `field`), and a Sandbox step's **Pull requests**
  (`pull`); and **Ask a person** (`logic.ask`) with actions;
- the registry's **Count changes by path** (`alcora/count-changes-by-path`).
  Installing the workflow installs it;
- a project setup command (Settings → Repositories) that keeps a shallow
  sparse clone of Next.js canary in `.nextjs-ref`, and **Sandbox snapshot**
  on, so the judges start from a snapshot that holds it. Without the clone
  the judges fail rather than judge (see the Merge judge's README);
- **Address PR review** 3.1 or later, whose **Merge judge sent it back**
  trigger takes the move that sends concerns back.

## When a change is ready

1. **Change ready.** A workflow (Address PR review, once the head is
   approved and its checks pass) moves the issue there. A person's move
   doesn't start it, so a hand move can't skip review. A newer move cancels
   a run still going.
2. **Check merge state** reads the issue and its open pull requests as they
   are now:
   - each is out of draft;
   - its checks passed;
   - its forge says it merges.

   When the change can't merge now, the run ends there. Its `pulls` (each
   one's number, repository, head, base, title, author, author's role and
   assignees), the branches the change ends up in (`into`) and the issue as
   it is now are what the rest asks about and merges.

3. **Nobody assigned, in Change ready?** Assigning the issue or any of its
   pull requests hands the change to a person, so nothing happens. Neither
   does it when the issue has left Change ready.
4. **Into main?** The change ends up in `main`: a stack's bottom goes into
   it, and separate pull requests each do. The rubric is `main`'s.
5. **Confidential?** A confidential change is never judged and never merges
   by itself. It is read when Check merge state runs, not when the run
   started.
6. **Any author outside the trusted roles?** Held when any pull request's
   author is neither `OWNER`, `MEMBER` nor `COLLABORATOR`, and isn't
   `alcora-dev[bot]`.
7. **Marked as a breaking change?** Held when any title is
   `type(scope)!: …`.
8. **Count changes by path** counts each pull request's files and lines:
   - `tests`: `tests/`, test and spec files, fixtures, e2e;
   - `docs`: `docs/`, Markdown;
   - `guarded`: `.github/`, `.changeset/`, `patches/`, `scripts/`,
     `.alcora/`, `pnpm-workspace.yaml`, `.npmrc`;
   - everything else is source, its `unmatched`.

   AGENTS.md, lint plugins, Playwright configs, package.json files and the
   lockfile aren't held for being touched. A new dependency is held after
   the judges (10).

9. **Touches CI, release or the merge workflow?** Held for any `guarded`
   file.

   No sandbox starts and no model runs before this point. The size limit
   comes after the judges (12), so a large change is judged too.

10. **Judge the change: parity** and **Judge the change: scope** (Merge
    judge, two sandboxes side by side with no forge access, started from the
    snapshot) are each given the pull requests in their **Pull requests**.
    Each reads every one's diff against its own merge base, what was said on
    it (its Behaviour table too, as a map of what to check against canary,
    never as evidence), the issue and Next.js canary. Each answers:
    - what kind of change it is;
    - whether it stays in scope (the issue's cases and the same bug at its
      other sites, dev and production or Node and Workers, are in scope;
      anything else is a follow-up, which the scope judge suggests in
      Alcora's inbox and which never holds the change);
    - whether a test proves it, and whether canary shows the behaviour it
      matches;
    - its concerns, drawn from what the maintainer has pushed back on
      before, each marked fixable when the change's author could fix it
      without anyone deciding. A contract change that brings vinext to
      Next.js's contract isn't one.

    Both `report`s are on the run. The questions after them wait for both.

11. **Their answers**, each a question, in turn:
    - _Both judges read the same heads, each against Next.js canary?_ Yes:
      their answers only count together when they judged the same pull
      requests at the same heads, and each found a canary clone. Each sandbox
      runs setup on its own, so the two may read different canary commits
      when canary moved, or one judge's refresh failed and it kept the
      snapshot's; that doesn't hold the change, and the maintainer's question
      shows both.
    - _Adds a dependency?_ No: no package new to a `package.json`, and none
      moved to a new source (off its workspace, to an `npm:` alias, or to git
      or a URL). The judge's template finds this from each `package.json` without the
      model.
    - _A maintainer's call waiting?_ No: the issue has no `merge judge:
      maintainer's call` label, which an earlier send-back put there for
      concerns only a person decides. With it, the judges' answers go
      straight to the maintainer (below), whatever they found.
    - _Concerns the change's author could fix?_ When either judge has one,
      even beside concerns only a person decides (those still hold the
      change once these are addressed), and **Sent back fewer than three times?** (the issue has no `merge judge:
      sent back three times` label) says yes, **Check merge state
      before sending it back** and **Still nobody assigned, in Change ready,
      not confidential, the same pull requests at the heads judged?** stop
      it if a person took the change, or someone pushed to it or changed its
      pull requests, while the judges ran. Then **List them on the pull request** posts one comment
      (on the change's first pull request) with both judges' fixable
      concerns, and each judge's others under a "For a person" heading.
      When there are any of those, **Mark it for a maintainer's call** labels
      the issue `merge judge: maintainer's call`, so once the change comes
      back the judges' answers go to a maintainer, whatever they find and
      whichever of its pull requests remain. **Sent back twice before?** and **Sent back
      before?** then label the issue `merge judge: sent back` the first time
      (**Mark it sent back**), `merge judge: sent back twice` the second
      (**Mark it sent back twice**) and `merge judge: sent back three times`
      the third (**Mark it sent back three times**): counted on the issue, the cap holds whichever pull requests
      remain. Then **Back to Change in review** moves the issue there from
      Change ready, with a note that starts "Merge judge:" and links the
      comment. A change sent back three times already goes on to the next
      question, where its concerns ask a maintainer. Address PR
      review's **Merge judge sent it back** takes that move: the change's
      author fixes each concern or declines it in a reply, and once its
      reviews approve its head again, the issue comes back to Change ready
      and both judges judge it again. A concern sent back once and answered
      is never sent back again: if it still holds, it asks a maintainer.
    - _Either judge raised a concern?_ No.
    - _Both judges: a parity fix, a bug fix, tests and docs, or a measured
      speed-up?_ Yes (a speed-up needs its gain measured and nothing
      slower; anything slower is a concern for a maintainer). They
      may name different ones of those (one judge's parity fix is often the
      other's bug fix); a parity fix still needs its Next.js reference.
    - _Both judges: kept to its issue?_ Yes.
    - _Proved by a test?_ Yes, for each judge (tests and docs need none).
    - _Found the Next.js behaviour it matches?_ Yes, for each judge (only a
      parity fix needs it).
    - _Both judges sure?_ Yes: both confidences are high.

    The first that isn't the answer needing no person asks a maintainer:
    **Merge it? A maintainer's call** (Ask a person) asks the project's
    members in Alcora, showing what each judge answered (kind, scope, proof,
    Next.js reference, concerns and confidence), the dependencies the change
    adds, its source lines, its first pull request and both reports.
    **Merge it** goes on to the merge (13), through the same takeover check
    as any other, without the size question: the maintainer saw the count.
    **Leave it with me**, or no answer within a week, leaves the change in
    Change ready. A newer move to Change ready cancels a run still waiting.

12. **Over 350 source lines, or not counted whole?** Tests, fixtures and
    docs have no limit. A count is whole when the forge listed every file.
    A change within the limit, counted whole, goes on to the merge. Any
    other, which the judges and every other question would merge, waits on
    **Merge it at this size?** (Ask a person), which asks the project's
    members in Alcora: it shows the source lines (and whether every file was counted),
    the change's first pull request, both judges' kinds and both reports.
    **Merge it** goes on to the merge, through the same takeover check as any
    other. **Leave it with me**, or no answer within a week, leaves the
    change in Change ready. A newer move to Change ready cancels a run still
    waiting, and asks again if that run gets this far.
13. **Check merge state again**, once the judges are done (and a maintainer
    has answered, when one was asked), and **Still nobody
    assigned, in Change ready, not confidential?** asks steps 3 and 5 of
    what it reads now. A person who took the change over, moved its issue
    or made it confidential while the judges ran stops the merge here. It ends the run too when the change
    can't merge now.
14. **Merge changes** squash-merges exactly the pull requests the first
    Check merge state read, the ones the judges read, at those heads, bases
    and titles. When the change is held up now, or an open pull request
    isn't one of them, nothing merges. A stack merges as one where GitHub
    stacks it, otherwise each in turn from the bottom.
    - **Merged:** Alcora closes the issue once the change is in.
    - **Queued:** the merge queue finishes it later.
    - **Not merged:** the issue stays in Change ready. If only part of it
      merged, the issue moves to Change stalled with the problem as its
      note.

In every case but a merge or a send-back, the issue stays in Change ready,
where the Inbox lists it for the maintainers. A change the judges left to a
maintainer, or over the size limit, is asked about too.

## Variables

- **Guidance:** the project's rules both judges read, `AGENTS.md` by
  default. Its "Parity Target, Scope and Accepted Deviations" section is the
  policy they apply.

To change what a question asks (the source-line limit, a role, a kind that
may merge), change the question on the canvas. To change what counts as
tests, docs or guarded, change Count changes by path's groups.

## Caveats

- The author question asks about the roles and the bot apart: any pull
  request outside the roles holds unless it is the bot's, and the other way
  round. So a change of one bot pull request and one member pull request
  is held.
- Breaking is read from titles alone.
- New dependencies are read from `package.json` files alone. A change to
  `pnpm-lock.yaml` with no matching `package.json` change, one that adds or
  redirects a package only in the lockfile, isn't seen.
- Examples count as source.
- A takeover in the moment between step 13's question and the merge isn't
  seen.
- A large change runs both judges before the size question, so it costs
  their sandboxes even when a maintainer then leaves it. So does a change
  that comes back with a maintainer's call waiting.
- A change held only because the judges read different heads, which a push
  while they ran does, isn't asked about: their answers are about different
  code, so it waits for its next move to Change ready.

## Not done here

The rest of the proposed flow isn't built yet:

- watching `main`'s checks after a merge, with a draft revert when they
  break;
- recording each outcome for calibration.

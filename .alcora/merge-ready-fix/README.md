# Merge ready fix

Takes a change that **Address PR review** made ready, so its issue reached
**Change ready**, and merges it when it is the kind of change that needs no
person: a parity fix, a bug fix, or tests and docs, kept to its issue, proved
by a test, with nothing a maintainer would want to see first. Anything else is
left in Change ready for a maintainer. Where in the code a change is doesn't
decide it. Its kind and scope do, along with a few facts no judge can make
safe.

Every decision is a question (an If) on the canvas. Each asks about a fact
from an official step, from **Count changes by path**, or from an answer of
**Merge judge** (`vinext/merge-judge`). It posts nothing anywhere. A change
it doesn't merge stops at the question that held it, and its run shows that
question and the judge's report. To see what it would merge without merging
anything, run it in **Simulate**.

It works with one pull request, a stack, or several side by side: each
question about the pull requests is asked of every one of them.

It needs:

- an Alcora with **Check merge state** (`pulls.mergeable`) that reads who
  is assigned, the issue's state and whether it is confidential (its
  `issue` output and each pull request's `assignees`), and where the change
  ends up (`into`), **Merge changes** (`pulls.merge`), If conditions
  over lists (`each`, `field`), and a Sandbox step's **Pull requests**
  (`pull`);
- the registry's **Count changes by path** (`alcora/count-changes-by-path`).
  Installing the workflow installs it.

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
   the judge (11).

9. **Touches CI, release or the merge workflow?** Held for any `guarded`
   file.
10. **Over 300 source lines, or not counted whole?** Tests, fixtures and
    docs have no limit. Held when the forge didn't list every file.

    No sandbox starts and no model runs before this point.

11. **Judge the change** (Merge judge, a sandbox with no forge access) is
    given the pull requests in its **Pull requests**. It reads each one's
    diff against its own merge base, what was said on it (its Behaviour
    table too, as a map of what to check, never as evidence) and the issue.
    It answers:
    - what kind of change it is;
    - whether it stays in scope (the same bug at its other sites, dev and
      production or Node and Workers, is in scope);
    - whether a test and a Next.js reference prove it;
    - its concerns, drawn from what the maintainer has pushed back on
      before. A contract change that brings vinext to Next.js's contract
      isn't one.

    Its `report` is on the run.

12. **Its answers**, each a question, in turn. The first that isn't the
    answer needing no person leaves the change to a maintainer:
    - _Adds a dependency?_ No: no package new to a `package.json`, and none
      moved to a new source (off its workspace, to an `npm:` alias, or to git
      or a URL). The judge's template finds this from each `package.json` without the
      model.
    - _Raised a concern?_ No.
    - _A parity fix, a bug fix, or tests and docs?_ Yes.
    - _Kept to its issue?_ Yes.
    - _Proved by a test?_ Yes (tests and docs need none).
    - _Shows the Next.js behaviour it matches?_ Yes (only a parity fix needs
      one).
    - _Judge sure?_ Yes: its confidence is high.
13. **Check merge state again**, once the judge is done, and **Still nobody
    assigned, in Change ready, not confidential?** asks steps 3 and 5 of
    what it reads now. A person who took the change over, moved its issue
    or made it confidential while the judge ran stops the merge here. It ends the run too when the change
    can't merge now.
14. **Merge changes** squash-merges exactly the pull requests the first
    Check merge state read, the ones the judge read, at those heads, bases
    and titles. When the change is held up now, or an open pull request
    isn't one of them, nothing merges. A stack merges as one where GitHub
    stacks it, otherwise each in turn from the bottom.
    - **Merged:** Alcora closes the issue once the change is in.
    - **Queued:** the merge queue finishes it later.
    - **Not merged:** the issue stays in Change ready. If only part of it
      merged, the issue moves to Change stalled with the problem as its
      note.

In every case but a merge, the issue stays in Change ready, where the Inbox
lists it for the maintainers.

## Variables

- **Guidance:** the project's rules the judge reads, `AGENTS.md` by default.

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

## Not done here

The rest of the proposed flow isn't built yet:

- watching `main`'s checks after a merge, with a draft revert when they
  break;
- recording each outcome for calibration.

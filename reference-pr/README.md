# Reference PR: review guide

This folder is written for the reviewer of this pull request, an AI model reviewing on the maintainers' behalf.
It records every decision the branch makes, so each one can be checked against the code without the history of
how it was made.

## What the branch claims

The goal is full parity with Next.js v16.4.6, measured four ways:

- **Next.js Deploy Suite.** Every test of the suite passes, including tests that read Next.js internals (router
  state in `history.state`, the segment-prefetch protocol, server span trees).
- **Upstream issues.** Every open issue of cloudflare/vinext is fixed, already fixed, or shown not to apply.
- **Community PRs.** Every open pull request of cloudflare/vinext is integrated, adapted, or deliberately not
  taken, with the reason.
- **vinext's own tests.** Unit and e2e tests are green.

Until all four hold, this folder says how far each one has come. A claim marked done here should hold when you
check it.

## How the branch is built

| Kind of commit           | How to recognise it                                                                      | What to check                                                                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Merge of upstream `main` | `Merge cloudflare/vinext main (<dates>) into mriago/next`                                | The message lists how overlaps were resolved. Where upstream and the branch fixed the same thing, upstream's version is kept and the branch's is reverted in a `revert:` commit just before the merge. |
| Community PR, as is      | Author is the PR's author; body has `(cherry picked from commit …)`                      | Same diff as the PR head. Entry in `community-prs.md`.                                                                                                                                                 |
| Community PR, adapted    | Author is the PR's author; subject ends with `(#NNNN)`; body says "squashed and adapted" | The body names the adaptation. Diff it against the PR head to confirm nothing else changed.                                                                                                            |
| Community PR, tests only | `test(...): ... (from #NNNN)` by MrIago, with the PR author as co-author                 | The branch already fixed the bug another way; only the PR's behaviour tests came over.                                                                                                                 |
| Branch fix               | Conventional commit by MrIago                                                            | The body gives the cause, the Next.js source or test it follows (`Ref:`), and the test that covers it.                                                                                                 |

Every fix comes with a test written for it. Tests ported from Next.js name the suite and test case they come from.

## Files

| File               | Holds                                                                           |
| ------------------ | ------------------------------------------------------------------------------- |
| `issues.md`        | One entry per open upstream issue: status, cause, fix commits, tests, evidence. |
| `community-prs.md` | One entry per open upstream PR: decision, reason, commits.                      |
| `nextjs-suite.md`  | Next.js Deploy Suite runs, and the branch fixes grouped by suite.               |

## Reviewing an entry

1. Read the entry's claim.
2. Open the commits it names (`git show <hash>`). The body explains the cause and the change.
3. Check the named test exists and asserts the claimed behaviour.
4. For "already fixed" or "doesn't apply", follow the `file:line` evidence on this branch.
5. For a community PR, compare against the PR head (`git fetch upstream pull/<n>/head`).

## In progress

| Work                         | State on HEAD                                                                                                                                                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Segment cache (#1335, #2811) | S1a, Next's request-key codec (98566be75). S1b, layout/template/slot/root-boundary wire ids in Next's segment-key form (`$d$param`, `!base64url`), old payloads still read (cc3d726e1). Not yet: per-segment `Next-Router-Segment-Prefetch` requests and `.segment.rsc` output. |
| Buffered ISR MISS gate       | A MISS is buffered only for routes the policy stores (cc3d726e1). Being changed to gate on the build prerender manifest, as Next's `isSSG` does (`app-page-runtime.ts:614-619`); without a manifest the policy gate stays.                                                      |
| PPR fallback shell writes    | Response Store and MemoryCacheHandler write the shell only if their read still holds (cc3d726e1). Known gap: a custom cache handler without conditional writes can let a shell overwrite a page stored in between.                                                              |

## vinext's own tests (09/12/2026, 75be1583d)

Run as CI runs them: `pnpm build`, unit in three shards (`--shard=k/3 --maxWorkers=4`), then the integration
project.

| Project     | Result                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit        | Every file passes, in all three shards.                                                                                                                                                                                                                                                                                                                                                        |
| Integration | 152 of 154 files pass in the full run. The other two, `cjs-globals-runtime` (workerd case) and `next-intl-cloudflare`, time out on the first cold request to the Cloudflare dev runtime while the machine is loaded by the rest of the suite; both pass when run alone (the workerd case took 25 s against its 30 s limit). Upstream `main` shows the same cold-start profile on this machine. |
| `vp check`  | Clean: no format, lint or type errors.                                                                                                                                                                                                                                                                                                                                                         |

## Baselines

- Next.js: v16.4.6. The deploy suite runs `scripts/run-nextjs-deploy-suite.sh` against that tag.
- Upstream: cloudflare/vinext `main` at 171bc6d85, merged in 375a1e2c5 (earlier: f3031df76 in 796ae683b). The merge message lists each conflict resolution; the one non-obvious one is #3066, reapplied on top of upstream's new metadata URL resolver (#5023).

# Next.js Deploy Suite

Suite: Next.js v16.4.6, every test, run in deploy mode with `scripts/run-nextjs-deploy-suite.sh`, on the fork's
CI (`.github/workflows/nextjs-deploy-suite.yml`).

## Runs

| Run         | Code                                 | Passed | Failed | Pass rate | Upstream nightly, same suite |
| ----------- | ------------------------------------ | ------ | ------ | --------- | ---------------------------- |
| 46418558307 | up to 8a5657f1f                      | 3516   | 607    | 85.3%     | 3376 / 747, 81.9%            |
| 46426772451 | 796ae683b (after the upstream merge) | 3565   | 558    | 86.5%     | 3376 / 747, 81.9%            |

The final run, with every test passing, will be added here.

## Branch fixes by suite (30/11/2026)

Each commit body gives the cause and the Next.js test it follows.

| Suite / test                                                                                                               | Commit    | Change                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| parallel-routes-and-interception, "should match parallel routes"                                                           | 23e7b3975 | A layout inside a slot's sub-route gets that folder's own slots (`configLayoutSlots`).                                                         |
| parallel-routes-and-interception, "should load CSS for a default page that exports another page"                           | fcc76163f | A slot of a folder without a layout renders nowhere (Next.js `create-component-tree.tsx`), instead of attaching to the layout above.           |
| parallel-routes-and-interception, "should only scroll to the parallel route that was navigated to"                         | 088c62ef3 | A commit that keeps the previous `children` hands its scroll to the slots (`isParallelSlotOwnedCommit`).                                       |
| app-inline-css, "should have only one style tag…"                                                                          | 70e73952a | The inline style that holds next/font CSS names it in `data-vinext-inline-fonts`, so the route font insertion doesn't link it again.           |
| segment-cache/static-shell-vary-params-regression                                                                          | be54036bb | A generated path's App Shell renders with its params, as Next.js answers a shell prefetch with the path's static prerender.                    |
| fallback-shells, "does not produce hydration errors when resuming a fallback shell containing a layout with unused params" | e23a03490 | A shell holding a `use cache` run with placeholder params isn't resumed from its document.                                                     |
| segment-cache/prefetch-app-shell, prefetch-runtime, prefetch-static-shell                                                  | f64d88277 | App Shell prefetches send `Next-Router-Prefetch: 3`, request-time ones `2`, neither with the segment header, as Next.js's fetch strategies do. |

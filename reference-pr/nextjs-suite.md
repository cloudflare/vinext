# Next.js Deploy Suite

Suite: Next.js v16.4.6, every test, run in deploy mode with `scripts/run-nextjs-deploy-suite.sh`, on the fork's
CI (`.github/workflows/nextjs-deploy-suite.yml`).

## Runs

| Run         | Code                                 | Passed | Failed | Pass rate | Upstream nightly, same suite |
| ----------- | ------------------------------------ | ------ | ------ | --------- | ---------------------------- |
| 46418558307 | up to 8a5657f1f                      | 3516   | 607    | 85.3%     | 3376 / 747, 81.9%            |
| 46426772451 | 796ae683b (after the upstream merge) | 3565   | 558    | 86.5%     | 3376 / 747, 81.9%            |
| 48135078493 | 822f88f6a                            | 3557   | 578    | 86.0%     | 3376 / 747, 81.9%            |
| 48146116947 | ae3a00337                            | 3365   | 507    | 86.9%     | 3376 / 747, 81.9%            |
| 48308659671 | 21c512e3a                            | 3666   | 457    | 88.9%     | 3376 / 747, 81.9%            |

Run 48135078493: 41 tests fixed and 61 regressed against 46426772451; the regressions (middleware-trailing-slash,
segment-cache prefetch shells, instrumentation-client-hook, legacy image unicode, loader-config, and five singles) are
traced to their commits in the regression mission. Run 48308659671: 259 tests fixed and 192 regressed against 48146116947. Run 48303546386 (6f4fb01da, 47.9%) is left out: the build type check ran on the suite's own test files, fixed in 4685b56e1 as Next does under `NEXT_PRIVATE_LOCAL_DEV`. The final run, with every test passing, will be added here.

## Branch fixes by suite (30/11/2026)

Each commit body gives the cause and the Next.js test it follows.

| Suite / test                                                                                                               | Commit               | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| parallel-routes-and-interception, "should match parallel routes"                                                           | 23e7b3975            | A layout inside a slot's sub-route gets that folder's own slots (`configLayoutSlots`).                                                                                                                                                                                                                                                                                                                                                                                                                       |
| parallel-routes-and-interception, "should load CSS for a default page that exports another page"                           | fcc76163f, 7b41bd444 | A slot of a folder without a layout renders nowhere (Next.js `create-component-tree.tsx`), instead of attaching to the layout above. 7b41bd444: upstream's `entry-templates` intercept-classification fixture had `@modal` slots in layout-less folders, so it lost its intercepts; the owners got layouts, expectations unchanged. Known gap: Next.js still rewrites a navigation into an intercept inside such a slot (and then renders only `children`); vinext drops the slot, so it navigates normally. |
| parallel-routes-and-interception, "should only scroll to the parallel route that was navigated to"                         | 088c62ef3            | A commit that keeps the previous `children` hands its scroll to the slots (`isParallelSlotOwnedCommit`).                                                                                                                                                                                                                                                                                                                                                                                                     |
| app-inline-css, "should have only one style tag…"                                                                          | 70e73952a            | The inline style that holds next/font CSS names it in `data-vinext-inline-fonts`, so the route font insertion doesn't link it again.                                                                                                                                                                                                                                                                                                                                                                         |
| segment-cache/static-shell-vary-params-regression                                                                          | be54036bb            | A generated path's App Shell renders with its params, as Next.js answers a shell prefetch with the path's static prerender.                                                                                                                                                                                                                                                                                                                                                                                  |
| fallback-shells, "does not produce hydration errors when resuming a fallback shell containing a layout with unused params" | e23a03490            | A shell holding a `use cache` run with placeholder params isn't resumed from its document.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| segment-cache/prefetch-app-shell, prefetch-runtime, prefetch-static-shell                                                  | f64d88277            | App Shell prefetches send `Next-Router-Prefetch: 3`, request-time ones `2`, neither with the segment header, as Next.js's fetch strategies do.                                                                                                                                                                                                                                                                                                                                                               |

## Deploy-mode expectations vinext doesn't follow

In deploy mode (`NEXT_TEST_MODE=deploy`) some Next.js tests expect what Vercel's platform does, not what
`next start` does. vinext does what `next start` does, so these stay failing on purpose:

| Suite / test                                                          | Deploy-mode expectation                                                                                       | vinext, like `next start`                                                                                                                           |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image-optimizer/avif-svg-signature-confusion`                        | Vercel's image CDN: an `INVALID_IMAGE_OPTIMIZE_REQUEST` body, and an SVG passed through labelled `image/avif` | 400, "image type is not allowed". Serving SVG bytes as AVIF is the confusion the test is named after                                                |
| `non-root-project-monorepo`, the four `import.meta.url` RSC/SSR cases | `file:///vercel/path0/apps/web/...`, Vercel's build directory                                                 | the real build path, encoded the same way                                                                                                           |
| `not-found-non-document`                                              | Vercel's CDN serves the prerendered 404 page as `text/html` for any `Sec-Fetch-Dest`                          | a plain-text 404 for non-document destinations (font, manifest), as `server/lib/is-non-html-sec-fetch-dest.ts` does; vinext since c2e10bc0e (#5132) |
| `instrumentation-hook`, edge pages and API routes                     | edge routes run in their own context with `NEXT_RUNTIME=edge` and call `register()` again                     | vinext runs every route in one Node runtime, so they see `instrumentationFinished=nodejs`. A design gap, not a loading bug                          |

## Round of 09/12/2026 (after run 48308659671)

Run 48308659671 showed 192 regressions against 48146116947. Each was traced to its commit; the fixes are in the
round's commit, each with a test written to fail without it. The causes:

- **Prefetch queue slots never released** (from a820e8b54). `fetchSegment` consumed a queued segment response
  without `releaseAppPrefetchFetchSlot`, so after a link or two all four slots were held and a click waited on a
  `/_full` prefetch that never started. Fixes shallow-routing, parallel-routes-scroll-owner,
  parallel-routes-revalidation, use-selected-layout-segment, interception-dynamic-segment, router-autoscroll.
- **No segment data for Cache Components pages** (from 00be63161, 98bcc737c). The build's internal segment-data
  request had no `_rsc` param and was redirected, and plain `"use cache"` pages were never measured. With no build
  tree, the runtime `/_tree` disabled prefetch on every node.
- **Head segment keyed without its page** (efceaa2df, a820e8b54). Two param-less pages shared one `/_head` entry;
  now keyed like Next's `getHeadRequestKey`.
- **Cache Components prerender**: the bound-args encryption IV counted as sync IO (b9937d111); a `"use cache"`
  input pending at the final stage closed instead of hanging (5e38dfeed); a client prerender's never-settling
  input didn't abort the HTML render (b41ebb4eb); a short-lived outermost cache wasn't left out of the static
  shell; the prerender sent `node` as its user agent, which `htmlLimitedBots: /.*/` reads as a bot.
- **Smaller**: root-params getter types (Next's `generateRootParamsTypes`), `bfcacheId` declared `readonly`,
  inline CSS keyed without `?dpl=`, `@mdx-js/react` injected by the deploy harness, a `/*` resolve alias
  rewriting vinext's own absolute imports, `require` inside a function hoisted to the top level, a doubled
  `Link` header over undici's 16 KiB limit, router-state validation on a static RSC request, the static-to-dynamic
  error on draft-mode and progressive-action renders, `beforeInteractive` preloads without
  `disableOptimizedLoading`, styled-jsx in externalized Pages dependencies, deep `next/dist/server/use-cache/*`
  imports, and `optimisticRouting: false`.

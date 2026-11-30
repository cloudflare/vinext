# Community PRs

Every open pull request of cloudflare/vinext, with the decision this branch made about it.

Decisions:

| Decision     | Meaning                                                                                            |
| ------------ | -------------------------------------------------------------------------------------------------- |
| `integrated` | Cherry-picked as is, author kept.                                                                  |
| `adapted`    | Its change, rewritten onto code that moved since it was opened. The commit body says what changed. |
| `tests-only` | The branch fixes the same bug another way that is kept; the PR's behaviour tests came over.        |
| `superseded` | Upstream `main` or another PR already fixes it. Names which.                                       |
| `not-taken`  | Not brought over, with the reason.                                                                 |

Open upstream PRs on 30/11/2026: 448. Entries are added as each one is decided.

## Entries

### #4960, fixes #4948: final-response cache veto recorded while the body streams

- Decision: `integrated`.
- Commit: 8abb13fc6.
- What it does: `finalizeWorkerCacheabilityAdmission` (`server/cacheability-request.ts`) reads `state.finalResponseVetoReason` after the body was captured, so a veto a late boundary records while streaming keeps the response private, instead of being ignored or turning into a static-to-dynamic 500.
- Tests: in the PR.

### #4957, fixes #4951: metadata `formatDetection` date and url keys

- Decision: `integrated`.
- Commit: 948808605.
- What it does: `MetadataHead` (`shims/metadata.tsx`) renders the five keys in Next.js's order (`telephone, date, address, email, url`).

### #4964, fixes #4950: pagination, abstract, classification, archives, assets, bookmarks, facebook, pinterest metadata

- Decision: `integrated`.
- Commits: f8326831a, 754fda0a0, 799ac7095.
- What it does: renders those fields, and resolves `archives`, `assets`, `bookmarks` and `facebook.admins` to arrays when merging, as Next.js does.

### #4966, fixes #4949: assetPrefix/deploymentId rewrites CSS `url()` of public/ files

- Decision: `integrated`.
- Commit: 719bf1ae7.
- What it does: `renderBuiltUrl` returns `undefined` for `context.type === "public"`, so Vite keeps `base + url`. Next.js never applies `assetPrefix` or `?dpl=` to public/ files.

### #4969, fixes #4968: request query in `__NEXT_DATA__.__vinext.routeUrl`

- Decision: `integrated`.
- Commit: 000e1246e.
- What it does: `routeUrl` carries the render path alone, in dev (`server/dev-server.ts`) and prod (`server/pages-page-handler.ts`).

### #4967, fixes #4955: dynamic metadata route sibling wins over a static one

- Decision: `integrated`.
- Commits: f39399121, b273989a2, 5dcfd9610.
- What it does: `scanMetadataFiles` sorts routes by source directory the way Next.js's `getSortedRoutes` ranks segments: static, then `[param]`, then `[...param]`, then `[[...param]]`.

### #4958, fixes #4952: a comment with a quote in next/font options disables self-hosting

- Decision: `tests-only`.
- Commit: 233326094.
- Why: the PR teaches the text scanner (`_findBalancedObject`) to skip comments. This branch reads next/font options by AST (cfc1b7d6c), and `propertyInsertion` (`plugins/fonts.ts`) adds the payload before the object's closing brace, so comments can't shift it. The plugin-level cases came over: a block comment with an apostrophe (google and local), and a line comment ended by CR, U+2028 or U+2029. The scanner's own unit cases don't apply.

### #4959, fixes #4954: CommonJS config with `require()` inside an expression under `"type": "module"`

- Decision: `integrated`.
- Commits: 0f9ef2faf, ec1dded04, 2f5552bfe.
- What it does: `shouldRetryAsCommonJs` (`utils/commonjs-loader.ts`) finds the statement that threw and checks that it reads the unbound global, instead of matching the frame's column.
- Relation: complements the branch's 396af67d9, which makes `vinext init` move a CommonJS `next.config.js` to `.cjs`. That one fixes `init`; this one fixes loading at runtime.

### #4963, fixes #4946: route `redirect()` returns middleware's status

- Decision: `integrated`.
- Commits: 4a9868478, 57db0ea6b.
- What it does: a route's or getServerSideProps' redirect status wins over the status middleware set. Applies to the App Router, the Pages Router and multi-stage HTTP.

### #4851, fixes #4850: optimize-imports resolves a barrel to its CJS build via the "node" condition

- Decision: `integrated`.
- Commits: 0bd51cf3e, 6416f5621.
- What it does: picks the barrel entry in the package's `exports` key order.

### #4736, fixes #4733: stop predicting an optimistic route after a rewrite answers it with another route

- Decision: `adapted`.
- Commit: 113c9db58.
- Adaptation: #4736 predates #4734, now in `main`. #4734 puts the matched route's manifest id in the payload (`routeGraphId`) and removes the pathname re-match (`matchRenderedRouteId`) that #4736 relied on. `isOptimisticRoutePredictionMismatch` now compares `routeGraphId` with the predicted route id, as #4733 anticipated, and its unit tests build payloads that carry one. The rest of #4736 is unchanged:
  - retiring the route, with an epoch guard against HMR;
  - retirement on server redirects, hard fallbacks and incompatible export payloads;
  - its e2e spec.

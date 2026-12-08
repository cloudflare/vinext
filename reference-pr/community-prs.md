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

### #1396, fixes #1356: `resolve.conditions` per Vite environment

- Decision: `not-taken`.
- Fixed instead by: cf80a1f8f.
- Why: it sets one condition list per environment, so on a Node.js server Edge code still resolves with `node`, which is what Next.js `test/e2e/import-conditions` checks (the fork suite fails 10 of its 12 tests with that model). It also adds `worker`/`workerd` to Edge resolution, which Next.js does not use: the test's `exports` map lists `worker` first and expects `edge-light`. The branch resolves per importer instead: bare imports from files only Edge roots reach use Turbopack's Edge conditions.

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

### #4739, fixes #4735: page CSS below an async layout blocks the loading.js fallback's first paint

- Decision: `adapted`.
- Commits: 28ab7603e, b8e7e168a, 918f9f945, 1150c1b2d.
- What it does: holds the reveal of the boundary whose page CSS is late, not the whole shell. It inlines late page CSS under `inlineCss`, links it with the CSP nonce, and links a streamed component that a loading fallback shares with the page inside the shell.
- Adaptation, two conflict resolutions in 28ab7603e:
  - `renderedRouteFiles` (`build/client-reference-groups.ts`) now maps file to element. It also lists the modules of the slots a slot sub-route's layout holds (`configLayoutSlots`, 23e7b3975 on this branch) under the owning slot's element.
  - `Slot` (`shims/slot.tsx`) keeps both this branch's `RenderedPageEntryContext` and the PR's `ElementStylesheetsContext`.

### #4961, fixes #4947: an intercepting route's force-dynamic makes direct loads of the owning route dynamic

- Decision: `integrated`.
- Commits: 1fd78c68a … ac9865356 (11).
- Conflict: one, in the route match `entries/app-rsc-entry.ts` builds. Both sides' fields are kept: this branch's `interceptingPageSegments` and `interceptingPageParams` (rewrite headers, 6fc9078af), and the PR's `interceptionForceDynamic`.

### #4962, fixes #4953: Link/router transitionTypes ignored; Suspense undefined beside ViewTransition in dev

- Decision: `integrated` earlier, in c7ea837c3 (29/11/2026).
- Why no new commit: c7ea837c3 brought the whole PR after its last commit (27/11). Its body says what was merged by hand onto this branch's navigation. It also keeps the branch's earlier `vinext check` support entry for transitionTypes.

### #4965, fixes #4956: generateStaticParams reading a root param no parent provided returns undefined

- Decision: `adapted`.
- Commits: ee2503b64 … f49b01123 (8).
- What it does: every generator runs in a generate-static-params root params scope, as in Next.js's work unit. A root param getter for a param no parent provided throws Next.js's error, naming the route in Next.js syntax. A nested `use cache` reads root params without the check. Metadata route generators get the same check.
- Adaptation:
  - This branch has generator walks the PR's base didn't: `resolveAppPageGeneratedStaticParams`, `resolveAppPageGeneratedStaticParamsFor` and `matchGeneratedStaticParams`, used by Cache Components shells and closed-param admission.
  - Their root params now come from one helper, `toGenerateStaticParamsRootParams` (`server/app-page-request.ts`), with the PR's semantics: always a scope, named with `patternToNextRoute`.
  - Their four callers pass `routePattern` (`app-page-dispatch.ts`, `app-page-ppr-runtime.ts`, `app-ppr-fallback-shell-production.ts`).
  - `getRootParam` keeps this branch's shell vary-param record beside the PR's scope read.

### #733, fixes #566: lightweight worker for static exports

- Decision: `adapted`.
- Commit: 0bd337b58, with `Co-authored-by: raed04`.
- Why not cherry-picked: the PR (01/04/2026) edits `packages/vinext/src/deploy.ts`; the deploy now lives in `packages/cloudflare/src/deploy.ts` and reads the resolved next.config, so a regex over the config text (the PR's `detectStaticExport`) is no longer needed.
- Kept from the PR: an assets-only Wrangler config for `output: "export"`, no Cloudflare Vite plugin required. The bot review's two findings on the PR (the deploy-time plugin guard, and `getMissingDeps` still asking for the plugin) are both handled.
- Different: the config is derived from the project's own Wrangler config (name, account, routes, environments, asset serving) instead of generated from scratch, so custom domains and `--env` keep working.
- Follow-up (3e836c76f): TOML configs (through the project's Wrangler parser) and cf projects (Build Output default Worker in assets-only mode) deploy assets-only too.

### #665, fixes #585: evaluate CommonJS node_modules in the Pages Router dev runner

- Decision: `adapted` (author southpolesteve kept as the commit author).
- Commit: af40618db, "This is #665 rebased on current main, with its review fixes".
- Kept from the PR: a CommonJS-aware evaluator in the Pages Router direct module runner for node_modules and `.cjs` files with CommonJS markers.
- Different: `/node_modules/` matched literally (Vite ids use forward slashes on Windows too), `createRequire` documented as loading sub-modules natively, and modules whose ssrTransform output has ESM import/export keys skip the CJS wrapper (an ESM dependency declaring its own `__filename` threw "Identifier '__filename' has already been declared" on the App Router node_modules CSS fixture).
- Test: `tests/cjs.test.ts`.

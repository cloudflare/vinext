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

### #76: feat: add Netlify as a deployment target (PoC) (@serhalp)

- Decision: `not-taken`.
- Why: draft that the author describes as an unreviewed proof of concept written by Claude, "do not use this for anything serious". It is a new hosting target plus three example apps, not Next.js behaviour. Our branch has no `netlify` code (`grep -rn netlify packages/vinext/src` is empty), and `packages/vinext/src/index.ts` has changed a lot since the PR's base.

### #104: feat(deploy): forward unknown CLI flags to wrangler deploy (@dragonkhoi)

- Decision: `not-taken`.
- Why: `packages/vinext/src/deploy.ts` no longer exists. `vinext deploy` moved to `@vinext/cloudflare` (0a48f0f7f, #2405), and `packages/vinext/src/cli.ts:252` now only prints a "moved" message. The new parser, `packages/cloudflare/src/deploy.ts:399`, still uses `strict: true`, already has its own `--config`, and deploys through either `cf` or `wrangler` (`resolveDeploymentTool`, :796). The PR would have to be rewritten from scratch. This is deploy CLI UX for the upstream product, not Next.js parity. If the feature is wanted, it belongs in a new upstream PR against `packages/cloudflare`.

### #196: fix: extract webpack resolve.alias from next.config plugins (#177) (@SeolJaeHyeok)

- Decision: `superseded`.
- Why: `probeWebpackConfig` in `packages/vinext/src/config/next-config.ts:2397-2403` runs the wrapped `config.webpack` and merges its aliases. It came in with 032a2afb4 ("preserve next.config plugin aliases for next-intl", #342) and has been extended since: resolve.extensions, next-intl catalog loader, and the narrower warning at :2555-2572. `next-intl/config` alias handling is at `index.ts:5247-5287`.

### #227: add automated PR review workflow with read-only token (@elithrar)

- Decision: `not-taken`.
- Why: draft that only touches upstream CI (`.github/workflows/new-pr-review.yml`, `.opencode/agents/*`) and depends on an external ask-bonk change. This is repo infrastructure, not runtime code.

### #240: docs: add field learnings from real migrations to skill docs (@southpolesteve)

- Decision: `not-taken`.
- Why: docs-only change to the upstream `migrate-to-vinext` agent skill. Those files have since been rewritten (they now cover `vp exec vinext-cloudflare deploy` and Vite 8 keys, SKILL.md:35,133), so the patch would not apply. No runtime effect.

### #329: fix: improve deploy auth UX (@southpolesteve)

- Decision: `not-taken`.
- Why: built against the old `packages/vinext/src/deploy.ts`, which was removed (0a48f0f7f moved deploy to `packages/cloudflare`). The current deploy code has none of the PR's pieces (no `wrangler whoami`/login planning, no `CLOUDFLARE_ACCOUNT_ID` resolution: grep across `packages/cloudflare/src` finds only `tpr.ts:368` and `deploy-help.ts:103` for the token). It also now supports `cf` alongside wrangler, so the design no longer fits. Upstream deploy UX, not Next.js behaviour. It would be a full re-implementation upstream.

### #392: perf: tee stream for ISR caching instead of full re-render (@james-elicx)

- Decision: `superseded`.
- Why: production Pages ISR already tees the body stream and stores the cache branch with no second render: `packages/vinext/src/server/pages-page-response.ts:707-735` (`bodyStream.tee()`, shell prefix/suffix stored with it). The dev server no longer writes Pages ISR at all (dev-server.ts only sets `ISR_NEVER_CACHE_CONTROL`), so the dev double render the PR removes is gone too.

### #404: perf: eliminate page probe double-execution of page components (@james-elicx)

- Decision: `superseded`.
- Why: a25516592 "perf(app-router): stop probing the page before RSC renders (#3699)" and 1e36a808a "remove the leftover page probe (#3701)". Only the layout probe is left (`entries/app-rsc-entry.ts:1851`, `server/app-page-probe.ts`). The render now decides redirects and dynamic usage, as in Next.js (fa7e8616e, #3698).

### #488: fix: replay render-time response headers for cached App Router responses (@JaredStowell)

- Decision: `not-taken`.
- Why: draft, 41 files and a ~5.8k-line diff against `app-page-cache`/`headers` shims that have been restructured since (`app-page-cache-finalizer.ts` and friends), so it cannot be applied. Next.js only replays headers the framework sets on `res` during render (`metadata.headers`, next.js `app-render.tsx:9124-9131`: link preload, location/status). Our branch already stores and replays those: `server/app-page-cache-finalizer.ts:479-509` (status headers plus `link`) and `server/app-page-cache.ts:236-261,414,445-455` (`storedHeaders`). The rest of the PR's scope (Set-Cookie and arbitrary shim headers written during page render) goes beyond Next.js, where a page render cannot set cookies.

### #536: feat: precompile next.config matchers at build time (@SeolJaeHyeok)

- Decision: `superseded`.
- Why: cb8f68bef "perf(config): embed redirect, rewrite and header sources compiled at build time". `config/config-source.ts:163,177` (`precompiledConfigSourcesCode`, `seedCompiledConfigSources`) is emitted by `entries/app-rsc-entry.ts:565-566` and `entries/pages-server-entry.ts:63-65`. Matching uses the path-to-regexp model from f18012ac4 (#4062).

### #594: feat: implement next/document with class-based Document and getInitialProps support (@james-elicx)

- Decision: `superseded`.
- Why: `shims/document.tsx:179-180` has the class `Document` with a static `getInitialProps(ctx: DocumentContext)` and exports the types (:31). Custom `_document.getInitialProps()` is called by `server/document-initial-head.ts` and used in dev (`server/dev-server.ts:337-386`) and prod (`server/pages-page-response.ts:586,673`). renderPage enhancers came in with 0fb9bd32b (#2034).

### #606: Improve build report route analysis with AST parsing (@Boyeep)

- Decision: `superseded`.
- Why: 3e0ae047f "fix(build-report): parse route exports with OXC AST (#1260)". `build/report.ts:27-28` uses Vite's `parseSync`/ESTree (OXC). That is the direction the maintainer asked for in the PR thread, instead of the TypeScript compiler API dependency this PR adds.

### #647: fix: prevent Suspense fallback flash during App Router client navigation (#639) (@southpolesteve)

- Decision: `superseded`.
- Why: navigation commits go through a persistent `BrowserRoot` (`server/app-browser-entry.ts:1526`). Its state updates run inside `startTransition` (:1618, :2343, :2487), which is the design this PR introduces as `NavigationRoot`. It came in with ef4192db4 (#690) and was refined by f101c0198 (#4146), c5f70f7c1 (#4134) and 5e84aeaeb (#4164). The remaining `flushSync` (:572) only covers history snapshot restore.

### #658: docs: refresh AI guidance for vp and Vite 8 (@southpolesteve)

- Decision: `superseded`.
- Why: `AGENTS.md` already uses `vp` (lines 28, 134-137). `CLAUDE.md` is already a symlink to `AGENTS.md`. The migrate skill already frames Vite 8 (`SKILL.md:133`) and the `vp exec` deploy (:35). The bot also flagged leaked local `/Users/steve/...` paths in this PR's README. Docs only.

### #732: feat(prerender): usability enhancements for pre-rendering (#565) (@raed04)

- Decision: `not-taken`.
- Why: draft adding vinext-only tooling: a progress bar with rates, `includeRoutes`/`excludeRoutes` globs, dry-run, and public `runPrerender` exports. Next.js has no equivalent. It classifies dynamic APIs with a regex in `report.ts`, which has since moved to OXC AST analysis (3e0ae047f), so it conflicts. Our `build/run-prerender.ts:53` already has its own `PrerenderProgress`. The bot reviews also raised open issues (regex false positives, duplicated counters, `**` glob semantics).

### #735: feat(prerender): support layout-level generateStaticParams (@raed04)

- Decision: `superseded`.
- Why: layout `generateStaticParams` already supplies parent params. `build/prerender.ts:641-700` (`resolveParentParams` over `appRouteLayoutStaticParamsGroups`) handles the `null` CF-proxy sentinel as pass-through (:676-678), empty results as pass-through (:684-687), and the `output: export` empty-params error. `server/app-prerender-static-params.ts:70-95` composes eager layout sources with lazy page sources. All of this follows Next.js `build/static-paths/app.ts`.

### #772: WIP POC: run next.js e2es (@james-elicx)

- Decision: `not-taken`.
- Why: draft that the author calls a "very early WIP POC" needing significant tidying. It is a ~13.7k-line diff across 50 files of runtime code, built on a base that has moved a lot. Our branch runs its own port of the Next.js suite (`reference-pr/nextjs-suite.md`, `tests/nextjs*`).

### #818: fix: strip Set-Cookie from App Route ISR cache entries (@southpolesteve)

- Decision: `not-taken`.
- Why: this deviates from Next.js. Next.js stores `toNodeOutgoingHttpHeaders(response.headers)`, set-cookie included, in the APP_ROUTE cache entry and replays it (next.js `build/templates/app-route.ts:358-397,487`). The maintainer pointed this out in the thread ("a deviation from Next.js"). Our `server/app-route-handler-response.ts:346-349` keeps `set-cookie`, which matches Next.js.

### #822: fix: always mark pages that receive searchParams as dynamic (@southpolesteve)

- Decision: `superseded`.
- Why: our branch marks dynamic when `searchParams` is read, whether or not the query is empty. `server/app-page-search-params-observation.ts:20-34` calls `markDynamicUsage()` from the thenable observer. This came from 1a480016f (#1788) and fa7e8616e (#3698). That is Next.js behaviour (dynamic on access). The PR instead marks every page that merely receives the prop, which is broader than Next.js and bypasses `force-static` handling.

### #877: ci: add Semgrep OSS scanning workflow (@hrushikeshdeshpande)

- Decision: `not-taken`.
- Why: the PR only adds `.github/workflows/semgrep.yml`. That is CI for the upstream repo, it changes no runtime code, and no maintainer has engaged with it. Upstream already runs `zizmor.yml` for workflow security.

### #879: [codex] Fix wrangler dev suspense streaming (@southpolesteve)

- Decision: `not-taken`.
- Why: draft. It works around Miniflare buffering (cloudflare/workers-sdk#8004) by setting `Content-Encoding: identity`. The author himself said they should prefer the upstream workers-sdk fix over a vinext-specific workaround. Issue #874 was closed on 2026-04-25 as a wrangler-only problem. The file it touches, `server/flight-hints.ts`, no longer exists on our branch.

### #887: fix(shims): skip body copy for GET/HEAD in NextRequest constructor (@agm151515)

- Decision: `superseded`.
- Why: 8a3155d0f ("null a framed GET/HEAD body on a NextRequest's Request input", #3649). `NextRequest` now calls `super(input, initWithoutInputBody(input, requestInit))` like Next.js (`packages/vinext/src/shims/server.ts:222-228`), and `initWithoutInputBody` with `hasGetOrHeadBody` (`server.ts:173-183`) nulls the framed body.

### #922: [codex] Add first-pass Pages Router deploy suite parity (@southpolesteve)

- Decision: `not-taken`.
- Why: a 12.6k-line draft spread across about 100 files, used as an umbrella. Its pieces have since landed separately: - the deploy-suite harness: 747bb0ec7 (#1189) - the Pages API slice: #1205, see below - these plugins and files exist on our branch: `css-data-url.ts`, `import-meta-url.ts`, `styled-jsx.ts`, `og-assets.ts`, `wasm-module-import.ts`, `server/pages-i18n.ts`, `server/client-trace-metadata.ts` - the `__N_REDIRECT` data redirects the bot flagged are in `server/pages-page-data.ts` and `server/dev-server.ts` The diff is far behind current code and cannot be applied.

### #1066: fix: prevent React externalization leak in App Router SSR (@StringerBell69)

- Decision: `superseded`.
- Why: issue #848 is recorded as `fixed-upstream` in `reference-pr/issues.md:120`, covered by test 35c8d5d18 (`tests/app-split-react-install.test.ts`). The fix is a `resolve.dedupe` that also covers vinext's own runtime imports.

### #1197: Implement segment-scoped useRouter bfcacheId semantics (@manNomi)

- Decision: `superseded`.
- Why: 82b272070 "feat(app-router): support useRouter bfcacheId semantics (#1588)", plus cda19e1c5 (#1739), 6005541c1 (#1743) and 39b10bae4 (#2070). In current code: - `__vinext_bfcacheIds` history state: `server/app-history-state.ts:8,216-252` - `BfcacheIdMapContext`: `shims/slot.tsx:551-675` - the spec exists: `tests/e2e/app-router/nextjs-compat/use-router-bfcache-id.spec.ts`

### #1205: Improve Pages API route parity (@southpolesteve)

- Decision: `superseded`.
- Why: every item is already on our branch: - `bodyParser` false / `sizeLimit`: `server/pages-api-route.ts:254-264` - piped responses not forced to end: `pages-api-route.ts:277-298` - `res.revalidate()` wired to `performOnDemandRevalidate`: `server/pages-node-compat.ts:723-732`, which also fixes the bot's "never wired in prod" finding - edge runtime through `server/edge-api-runtime.ts` - global `AsyncLocalStorage` installed in `server/server-globals.ts:116-117`, on the real execution path, unlike the PR's test-only helper

### #1393: fix(css): compile SCSS before LightningCSS minification (@james-elicx)

- Decision: `superseded`.
- Why: ce29f9c6a "preprocess SCSS CSS-module composes deps via SassAwareFileSystemLoader (#1882)". The loader is in `plugins/sass.ts:412-532`, and `tests/scss-composes.test.ts` ports the same Next.js fixtures (composes-external, nm-module, nm-module-nested). Issue #1343 is closed.

### #1591: feat: payloadcms (@z-zahi)

- Decision: `not-taken`.
- Why: draft ecosystem fixture of more than 20k lines, plus pnpm-workspace and CI changes. The maintainer asked for it to be rebuilt from `create-payload-app` output in separate commits on `james/payload-cms`. The author's version adds aliases to work around export detection.

### #1640: fix(build): emit assets referenced via new URL(...,import.meta.url) in SSR (@james-elicx)

- Decision: `superseded`.
- Why: #1346 is recorded as `fixed-upstream` in `reference-pr/issues.md:136`: the fork's deploy suite passes react-version 5/5. Our branch fixes it differently, in fb273965a: - `ignore-dynamic-requests` compiles `import(new URL(...).href)` into a `MODULE_NOT_FOUND` rejection (`plugins/ignore-dynamic-requests.ts:719-720`), which is how webpack treats a too-dynamic import. - The socket-error backstop absorbs it and installs for a running server even under `NODE_ENV=test` (`server/socket-error-backstop.ts:311-317`). That covers the PR's `VINEXT_NEXT_DEPLOY_TEST` change. The Next.js fixture only requires that the build does not break. The PR's emit-to-disk plugin would preserve the import instead, which goes beyond what the fixture needs.

### #1645: fix(i18n): serve public files after rewrites land on them (@james-elicx)

- Decision: `superseded`.
- Why: 68414e68a "re-enter filesystem routes after rewrites (#2032)" and f517288f4 (#2714). - `server/pages-request-pipeline.ts` has `FilesystemRoutePhase = "direct" | "beforeFiles" | "afterFiles" | "fallback"` (line 137) and `isServableFilesystemRoute` / `fetchWorkerFilesystemRoute` against `publicFiles` (lines 161-260). It re-checks after each rewrite stage (steps 9 and 12, around lines 931-1137). - Issue #1336 is closed.

### #1650: fix(middleware): shim __filename and __dirname for user proxy/middleware (#1546) (@james-elicx)

- Decision: `superseded`.
- Why: f3f120eb5 "define CJS path globals in bundled modules (#1740)". The `import-meta-url` plugin turns free server-side `__filename`/`__dirname` reads into the emitted module path (`plugins/import-meta-url.ts:6-7,97,414-419`). Covered by `tests/cjs-globals-runtime.test.ts`. Issue #1546 was closed after `proxy-nfc-traced` passed the deploy suite.

### #1658: fix(prod-server): apply next.config headers() to static assets (#1551) (@james-elicx)

- Decision: `superseded`.
- Why: b3d407a6f "prioritize config cache headers for metadata assets (#1953)" and f36959dea (#1700). Both Next.js tests the PR targets are ported in `tests/app-rsc-handler.test.ts:15886-15925` (no-duplicate-headers-middleware and -next-config; `favicon.ico` is an app metadata route). Issue #1551 is closed as passing.

### #1661: fix(build): bundle nested copies of serverExternalPackages (#1503) (@james-elicx)

- Decision: `superseded`.
- Why: 09f6a0d09 "preserve transitive external versions (#2887)". `plugins/transitive-externals.ts` compares the importer's resolution with the root's and bundles the nested copy when they differ, which is the same `baseResolveCheck` mirror.

### #1679: fix(pages-router): keep 'use server' files outside app/ as normal modules (#1476) (@james-elicx)

- Decision: `not-taken`.
- Why: the plugin decides by file location. It strips `"use server"` from any file outside `appDir`, so a shared `lib/actions.ts` or `src/actions.ts` imported by App Router pages stops being a Server Action. That is a very common pattern.

### #1728: chore(vinext): bundle zero-dep leaf utilities into dist (@james-elicx)

- Decision: `not-taken`.
- Why: draft packaging chore. Upstream later adopted the `alwaysBundle` mechanism (`packages/vinext/vite.config.ts:47-56,101-102`, with `image-size` already bundled and a devDependency). `ipaddr.js` must stay a runtime dependency: dev loads it natively from node_modules (`index.ts:3667-3672`). `web-vitals` is a packaging choice of the upstream repo.

### #1745: fix(routing): normalize Windows route paths (@skyswordw)

- Decision: `superseded`.
- Why: 1860632d8 "migrate path handling from node:path to pathslash (#2502)". The routing modules import `pathslash` (`routing/app-route-graph.ts:7`, `routing/pages-router.ts:1`), and `routing/file-matcher.ts:202-225` passes every `fs.glob` match through `toSlash`. Windows path coverage exists in `tests/app-route-graph.test.ts:2178-2187` and `tests/routing.test.ts`. Issue #1605 is still open upstream as an umbrella issue.

### #1792: ci: add Windows to the test matrix (verification phase) (@shulaoda)

- Decision: `not-taken`.
- Why: the PR is labelled "not for merge as-is" and is pure upstream CI (`ci.yml`, a timings script). Our `ci.yml:171` already has `os: [ubuntu-latest, windows-latest]`, and Windows test fixes like 25dc2f3f2 (#2698) are already in.

### #1842: fix(build): [POC] server dynamic-import-vars for RSC env (#1533) (@james-elicx)

- Decision: `superseded`.
- Why: 70ee909ad "support extensionless variable imports (#1958)", in `plugins/extensionless-dynamic-import.ts`. `tests/fixtures/app-basic/app/nextjs-compat/dynamic/extensionless-import/page.tsx` ports the same Next.js `test/e2e/app-dir/dynamic-import` case, plus the prefixed, JSON and suffixless variants the POC said it lacked. It is asserted in `tests/nextjs-compat/dynamic.test.ts:198-207`. Issue #1533 is closed, and the PR is a self-declared unsafe POC.

### #1849: fix(build): drop browser export condition for Workers SSR rendering (@james-elicx)

- Decision: `superseded`.
- Why: `vinext:server-conditions` plugin in packages/vinext/src/index.ts:7195-7218 strips `browser` from `rsc`/`ssr` `resolve.conditions` and the rolldown optimizer `conditionNames`, from 965750bbd "fix(build): preserve server export conditions (#2918)". Same behavior, different placement (configEnvironment, enforce post) than the PR's configResolved helper.

### #1871: fix(use-cache): support nested cache functions passed as props (@james-elicx)

- Decision: `superseded`.
- Why: 373e8264a "feat(use-cache): support callable cached functions with rsc plugin api (#2156)" added the `use-cache-nested-fn-props` fixture and `tests/e2e/app-router/use-cache.spec.ts:383-395` ("should be able to use nested cache functions as props"), the exact Next.js test this PR targets. The PR diff is also against a stale base (CI/playwright/lockfile noise).

### #1874: refactor(cli): spec-driven command framework (dev/build/start/init migrated) (@james-elicx)

- Decision: `not-taken`.
- Why: pure refactor of the CLI into `packages/vinext/src/cli/*`, no Next.js parity change. Our branch still has the single packages/vinext/src/cli.ts (567 lines) that diverged a lot since June; porting would be a rewrite with no behavior gain. Unmerged upstream for 6 months.

### #1899: fix(fonts): filter preloads by subsets and externalize @font-face CSS (@james-elicx)

- Decision: `superseded`.
- Why: the same change landed upstream as 67741ea56 "fix(fonts): filter preloads by subsets and externalize @font-face CSS (#1897)": packages/vinext/src/build/google-fonts/find-font-files-in-css.ts, tests/google-fonts/find-font-files-in-css.test.ts and tests/fixtures/font-google-subsets exist on our branch. 673ca7246 builds on it.

### #2018: fix(routing): match routes inside dot-directories (@Xplod13)

- Decision: `superseded`.
- Why: d7635d34a "fix(routing): discover dot-directory routes (#2531)" fixed `scanWithExtensions` in packages/vinext/src/routing/file-matcher.ts. tests/app-route-graph.test.ts:1695 covers `.well-known/openid-configuration/route.ts`, and tests/file-matcher.test.ts covers it too. The PR's pages-router.ts change is only a comment.

### #2024: feat(image): recursive-url guard and images.localPatterns parity (@james-elicx)

- Decision: `superseded`.
- Why: the recursive guard is in packages/vinext/src/server/image-optimization.ts:471-476 (`RECURSIVE_IMAGE_URL_RE` on the decoded pathname, citing Next.js's `"url" parameter cannot be recursive`). `localPatterns` is enforced at image-optimization.ts:477-487 through packages/vinext/src/server/image-local-patterns.ts (`matchLocalPattern`/`hasLocalMatch`), from f2050c539 (#4455).

### #2027: fix(pages): align on-demand ISR regeneration semantics (@james-elicx)

- Decision: `superseded`.
- Why: 9596b7249 (#1856) passes `revalidateReason: "on-demand"`, and 71dbb45ca (#2495) isolates on-demand revalidation requests. tests/nextjs-compat/revalidate-reason.test.ts and the tests/pages-router.test.ts:1719 port cover it. `x-nextjs-cache: REVALIDATED` is at pages-page-response.ts:793 and in dev at dev-server.ts:1407/1463. `revalidate: false` is preserved at pages-page-data.ts:150/160/558. The PR's same-isolate write-coordination layer touches isr-cache.ts/kv adapter files that diverged heavily. Not worth adapting without a failing test.

### #2035: fix(build): honor runtime package export conditions (@james-elicx)

- Decision: `superseded`.
- Why: our own cf80a1f8f (`vinext:edge-runtime-conditions`, packages/vinext/src/plugins/edge-runtime-conditions.ts) resolves Edge-only importers with Turbopack's Edge conditions per importer. That is the model recorded for #1396/#1356 in reference-pr/community-prs.md and issues.md:137. The PR's per-runtime virtual proxy-module model (`plugins/runtime-export-conditions.ts`, not on our branch) is a competing design. Its og-assets part (copy yoga/resvg wasm for ssr too) is already handled in plugins/og-assets.ts:269/326/346. Its tests target its own plugin internals.

### #2036: fix(router): match basePath router event semantics (@james-elicx)

- Decision: `superseded`.
- Why: 486653bdb "fix(router): preserve basePath in Pages Router events (#2888)". Ports at tests/shims.test.ts:22573/22633/22717 and tests/e2e/pages-router-basepath-dev/navigation.spec.ts:3 cover Next.js `test/e2e/basepath/router-events.test.ts`. reference-pr/issues.md:134 records fork deploy-suite `basepath/router-events` 4/4.

### #2037: fix(router): ignore superseded page loader failures (@james-elicx)

- Decision: `superseded`.
- Why: stacked on #2036 (superseded above). The failed-route message `"Failed to load static props"` plus routeChangeError then hard navigation is at packages/vinext/src/shims/router.ts:2573-2582. That matches Next.js, which `markAssetError`s the 5xx (router.ts:603-613) and hard-navigates in `handleRouteInfoError` (2046-2062). The PR body's "keep the page mounted on 5xx" is not what its diff or Next.js does. A late failure from a superseded navigation is swallowed by `runNavigateClient` (router.ts:~3155-3160, `eventContext?.cancellationEmitted` returns "cancelled" before any hard navigation).

### #2045: fix(build): support dynamic local images in web workers (@james-elicx)

- Decision: `superseded`.
- Why: c2362842c "fix(build): support deployed web worker graphs (#2314)" added packages/vinext/src/plugins/worker-image-imports.ts (same `\0vinext-worker-image-meta:` StaticImageData transform for worker graphs, with deployment-id query via `appendDeploymentIdQuery`).

### #2082: fix(cache): decide ISR cache-key hashing on the suffix-free key (@Xplod13)

- Decision: `superseded`.
- Why: the mismatch needed a seed path building `isrCacheKey(...) + ":html"` while reads used `appIsrHtmlKey`. On our branch every suffixed key goes through `buildCacheKey(prefix, pathname, suffix)` (packages/vinext/src/server/isr-cache.ts:524-530, `appIsrCacheKey` 556-564). The Cloudflare seeder uses `appIsrCacheKey(..., suffix)` too (packages/cloudflare/src/cache/static-assets-adapter.build.ts:113/143). No caller concatenates a suffix (grep). Seed and read already agree. Changing the threshold would also re-key existing long-path entries.

### #2214: fix(pages): preserve middleware response metadata in hybrid routes (@james-elicx)

- Decision: `superseded`.
- Why: `applyPagesMiddlewareContext` in packages/vinext/src/server/app-pages-bridge.ts:139-163 does the same merge (non-cookie headers, additive Set-Cookie, middleware status via `mergeHeaders`) and is applied at :413-414. It came from aec4421b2 (#2730).

### #2215: fix(app-router): preserve layout identity during soft navigation (@james-elicx)

- Decision: `superseded`.
- Why: 0ea90fdba "fix(app-router): preserve layouts across soft navigation (#2316)", same author, same reducer/BFCache identity and history-restore fixes, with tests in tests/app-browser-entry.test.ts and tests/e2e/app-router/layout-persistence.spec.ts. The link-soft-push/replace/target and template-server fixtures exist. Fork deploy-suite `app-dir/app` 103/103 (reference-pr/issues.md:134).

### #2216: fix(middleware): preserve Pages rewrite state and cache isolation (@james-elicx)

- Decision: `superseded`.
- Why: the suites this PR targets pass on our branch. Fork deploy-suite run 46426772451 (Next.js v16.4.6): `middleware-general` 134/134 (index 66/66, node-runtime 68/68) and `middleware-trailing-slash` 23/23 (reference-pr/issues.md:134-135). Query preservation on rewrite comes from bc586788a (#1375), plus the later Pages data fixes listed there. The PR's `pages-middleware-rewrite-cache.ts` does not exist here, and its changes span ~10 heavily diverged server files.

### #2217: fix(pages): match custom document head ordering (@james-elicx)

- Decision: `superseded`.
- Why: charset-first in custom Documents landed as d1fb2ebf5 (#2909, "keep charset first in custom document heads"), plus 376dcef7f (#3391, adjacent head tags without whitespace nodes: the "serialization noise" the author found in the last comment). Nonce/crossOrigin propagation is already on the branch: `crossOrigin` config in `config/next-config.ts:307,793,2267`, Head/NextScript markers in `shims/document.tsx:95-100,161-165`, attribute splicing in `server/pages-document-asset-props.ts:36,138-147`, and `crossOrigin` on asset tags in `server/pages-asset-tags.ts:229-261`. On 2026-07-22 the author also stopped counting its last open Next.js row as a functional failure.

### #2218: fix(pages): preserve prerender rewrite query parity (@james-elicx)

- Decision: `not-taken`.
- Why: the author retired it on 2026-07-22: "this PR no longer retains a unique functional failure". The row it owned moved to open #2454 and #2216, neither of which is on the branch. The branch follows Next.js's own mechanism instead: the initial `isReady` predicate is in `shims/router.ts:1522-1548` (`hasRewrites`, autoExport, search), the `_h` hydration replace in `entries/pages-client-entry.ts:339-350`, and client-side config rewrites through `__VINEXT_CLIENT_REWRITES__` in `shims/router.ts:2024-2058`. The PR uses a different design (transporting the server-resolved query in `initialResolvedQuery`). It also drops the side-effect import of `instrumentation-client` that runs before hydration (#1474 behaviour), which would be a regression here. If the static `next.config` rewrite-query row still fails, look at #2454, not this PR.

### #2219: fix(app): preserve metadata icons across navigation (@james-elicx)

- Decision: `superseded`.
- Why: eb3b15fdc (#2320, "reconcile streamed metadata icons") is on the branch, and the hardening after it is too (ebc83be7c, 4144f040a, 124e79dd0). Streamed icons carry a per-route `data-vinext-streamed-icon` key (`server/app-page-route-wiring.tsx:980-1030`, which includes the nonce-aware reinsertion script). `StreamedIconsInsertion` → `reconcileStreamedIcons` (`shims/streamed-icons.tsx:18-52`) moves body icons into head on every commit and removes icons from other keys. That handles replacing icons on navigation, clearing them on icon-less routes (empty key), and back/forward, which is what this PR targets with its own `data-vinext-relocated-metadata-icon` mechanism. The PR's e2e test asserts its own attribute name, so it would not port as is.

### #2227: fix(image): align Next.js image parity (@james-elicx)

- Decision: `superseded`.
- Why: the local ref `pr-2227` (= PR head fbd0bbbe5) is not merged. The branch did this scope its own way: merge 654cb76af (feat/image-build) with 63fc0f158 (Node remote optimization guarded against SSRF), b5b41e5f2, 4b4c051d9 (trailingSlash, custom-loader srcSet, `images.loaderFile`), 92c3df618 + 24b20335a (internal redirects), 32e573bc9 (data:/blob:), 3c99f1828, 418ea9f24, 17f3a76ca, 6f8297772, d08829081, and more. `server/node-remote-image.ts` already does the DNS-pinned lookup (`:116-172`), honours `dangerouslyAllowLocalIP` (`:287-301`) and caps `maximumResponseBody` (`:346`). `server/image-optimization.ts` has `qualities`, `contentDispositionType`, `minimumCacheTTL` and `maximumResponseBody` (`:84-132`). The PR's 4340/-570 diff would conflict almost everywhere.

### #2232: fix(css): preserve dynamic global CSS ownership (@james-elicx)

- Decision: `superseded`.
- Why: the PR's exact head a1836e62d is an ancestor of HEAD, through merge d24016fb4 ("Merge branch 'pr-2232' into mriago/next"). Follow-ups: e3edf0106 (pathslash) and 155611a23. Recorded in `.claude/missao-100.md:176`.

### #2235: fix(app-router): refresh persisted parallel slots (@james-elicx)

- Decision: `superseded`.
- Why: the same author's successor fbf77b17d (#2880, "refresh retained parallel routes") is on the branch. It added `server/app-browser-supplemental-refresh.ts`, the interception cache-busting and the planner changes. It was later refined by 482fa2727 (#4279), a7515833b (refresh a retained slot at its recorded URL, query included, citing Next.js parallel-routes-revalidation) and 13e855afe. Fixture `app-basic/app/dynamic-interception-revalidate` exists.

### #2236: fix(cache): bypass unstable cache in draft mode (@james-elicx)

- Decision: `superseded`.
- Why: 77d67a98c (#2319, same title, same author). `shims/cache.ts:872-946` skips the resume read, the handler read and the write when `isDraftModeEnabled()`. The draft secret is kept across action rerenders in `server/app-server-action-execution.ts:484-485,1999`.

### #2237: fix(pages): match ESM externals behavior (@james-elicx)

- Decision: `superseded`.
- Why: 3ec5bdc68 (#2877, "support Pages Router ESM externals") created `plugins/pages-node-externals.ts` and `tests/esm-externals.test.ts`, both later extended (fd0b86614, bd0649c0d).

### #2241: fix(router): refresh shallow rewrite query state (@james-elicx)

- Decision: `superseded`.
- Why: bdc7703b5 (#2891, "align middleware rewrite navigation", same author) changed `getPathnameAndQuery` (`shims/router.ts:1478-1488`) so a later shallow navigation's visible search replaces stale same-key rewrite query state, while route params stay authoritative. It is covered by `tests/shims.test.ts:20754` ("lets a shallow visible query update override stale middleware rewrite query state") and `tests/e2e/pages-router/middleware-shallow-link.spec.ts`. Optional: the PR's prod e2e `middleware-shallow-routing.spec.ts` (middleware-injected query across deep and shallow navigation) could be ported as extra coverage.

### #2243: fix(app-router): preserve static search params suspense fallback (@james-elicx)

- Decision: `superseded`.
- Why: f48aeb584 (#2882, "bail out static search params rendering"). `shims/navigation.ts:702-712` throws `BailoutToCSRError` from `useSearchParams()` during static generation, except under force-static. It was extended to cache candidates and ISR (b7a57adf7 #3878, `searchParamsGate` at `:713-721`).

### #2244: fix(otel): restore clientTraceMetadata parity (@james-elicx)

- Decision: `superseded`.
- Why: 7cad67080 (#2371, "restore client trace metadata parity", same author), followed by 44cd1357d (#3278) and 04a868a41 (#3296). `server/client-trace-metadata.ts:62-66` reads the OpenTelemetry v1 global registry (`Symbol.for("opentelemetry.js.api.1")`).

### #2247: fix(config): honor custom TypeScript config parity (@james-elicx)

- Decision: `superseded`.
- Why: 44ca5ab2f (#2633, "honor custom TypeScript config path") added `typescript.tsconfigPath` to the config, made it drive the alias resolution, and stopped auto-enabling Vite's native `tsconfigPaths` when a custom path is set. Tests are in `tests/tsconfig-paths-vite8.test.ts`. `extends` (string/array) with cycle detection is in `config/tsconfig-paths.ts:18,56-64`. jsconfig `baseUrl`: 7418c6530 (#4900). `check.ts:266` reports the option as supported. The PR's extras (reload when an inherited config changes, the `nextjs-compat/custom-tsconfig.test.ts` port) were not checked one by one. If wanted, that test could come over as tests-only.

### #2254: fix(app-router): preserve route runtime boundaries (@james-elicx)

- Decision: `not-taken`.
- Why: the PR gives each route its own `process.env.NEXT_RUNTIME` by duplicating modules under a `?__vinext_app_runtime=` query. Upstream later declared exactly this out of scope: d02806b43 (#2878) classifies `test/e2e/app-dir/next-after-app-deploy` as unsupported, with the reason that vinext "does not implement Next.js's per-route legacy Edge Runtime bundle or route-specific process.env.NEXT_RUNTIME constant" (`tests/compatibility-support.test.ts:42-52`, `apps/web/app/compatibility/suite-support.ts:71`). The branch stamps `"nodejs"` on every server environment (`index.ts:3427-3450`, `:9660-9675`). The branch's own Edge work, cf80a1f8f (edge-runtime-conditions, per-importer resolution in one graph), deliberately keeps one copy of shared files. If the fork ever wants that suite, this PR is the only implementation. It would need a heavy rework against `entries/app-rsc-entry.ts`, `entries/app-rsc-manifest.ts`, `index.ts` and `plugins/edge-runtime-conditions.ts`.

### #2292: fix(perf): widen dev cold-start noise threshold (@TheAlexLichter)

- Decision: `not-taken`.
- Why: it only changes the upstream repo's PR benchmark comment (`benchmarks/perf/format-pr-comment.mjs` still uses 1.5% here, at `:77-155`). This is CI reporting infra for upstream PRs, with no runtime behaviour.

### #2312: fix(config): encode destination query params (@james-elicx)

- Decision: `superseded`.
- Why: 336450ae4 (#2494, "escape destination query params") and 30d1c3ea9 (#3810). `tests/shims.test.ts:17503-17530` asserts the PR's exact case (`/search/foo%26admin=true` → `q=foo%26admin%3Dtrue&fixed=1&term=foo%26admin%3Dtrue`, path substitution raw while the query value is escaped). The substitution in `config/config-matchers.ts` now follows Next's `prepareDestination`/`compileNonPath` (`:723-760`, `:1372`, `:1464`).

### #2315: fix(pages): pin on-demand revalidation origin (@james-elicx)

- Decision: `superseded`.
- Why: 71dbb45ca (#2495, "isolate on-demand revalidation requests") and 7cb03ce2c (#4032). `server/pages-revalidate.ts:63-73` refuses to revalidate without an in-process dispatcher or a server-owned `trustedOrigin`, and never uses the inbound Host. `:166-178` rejects a `urlPath` whose resolved origin differs (`target.origin !== origin`), and `:194-199` normalizes the origin.

### #2330: fix(app-router): classify static metadata after rendering (@james-elicx)

- Decision: `superseded`.
- Why: 2ec4a7f83 (#3714, same author, "put generated metadata in <head> of a page that may be stored, as Next.js does") covers what the PR targets (`metadata-static-generation` / `metadata-streaming-static-generation`: titles missing from `<head>`). `metadataPlacement` is decided in `server/app-page-element-builder.ts:761-770` with `placeStreamedMetadataInHead`, set for stored renders and regenerations in `server/app-page-dispatch.ts:1945,2305,2435`. The PR's post-render classification (`app-pending-metadata.tsx`) is a different design, and the files it touches have been rewritten since.

### #2331: fix(app-router): stream ancestor loading boundaries (@james-elicx)

- Decision: `superseded`.
- Why: f73ae46ed (#2641, "stream nested loading boundaries", co-authored by James) added the PR's own parity fixtures `app-basic/app/slow-layout-with-loading` and `slow-layout-and-page-with-loading`. It was followed by 11771c491 (#4220, "render an ancestor loading boundary once below nested layouts").

### #2334: fix(app-router): preserve require package conditions (@james-elicx)

- Decision: `superseded`.
- Why: 1ca8763fe (#2881, "preserve require export conditions") added `plugins/require-condition-resolution.ts`. `tests/require-condition-resolution.test.ts:10-11,169-196` ports the same Next.js test, `test/e2e/app-dir/client-module-with-package-type`. Note: the working tree has uncommitted require-condition work (`tests/cjs.test.ts` modified, `tests/.require-condition-*` temp dir) from another session.

### #2343: fix(router): restore shallow history snapshots (@james-elicx)

- Decision: `superseded`.
- Why: the same author's later #2885 is on the branch (0e2881066, "restore shallow history tree snapshots"), along with #2829 tests (609d2227f) and #3706 (6264a2d75). Raw `pushState`/`replaceState` keep vinext metadata through `createExternalHistoryStatePreservingMetadata` and claim a tree snapshot (`shims/app-router-navigation.ts:3340-3418`, `claimCurrentHistoryTreeSnapshot`). They discard pending navigation the way Next.js's ACTION_RESTORE does (:3383). They also flush a committing navigation's URL first, so a write from a destination layout effect lands on top of it (:3349-3351), which covers the PR's layout-effect fixture. Popstate restores the snapshot before any RSC traversal (`server/app-browser-entry.ts:3651-3678`). Fork suite: `shallow-routing.test.ts` passes 15 tests. The 2 failures are "a component that suspends on data…" cases, which this PR does not cover. The PR's 15/15 target corresponds to those 15 passes.

### #2346: fix(app-router): restore shallow history traversals (@james-elicx)

- Decision: `superseded`.
- Why: same area as #2343, covered by 0e2881066 (#2885) plus the popstate path at `server/app-browser-entry.ts:3631-3678`. That path restores a matching snapshot, or commits the URL without navigating for the current external tree (`shouldCommitPopstateUrlWithoutNavigation`), with no RSC fetch. The PR's target row, "back and forward > client-side navigation > should support setting a different pathname reflected on usePathname…", passes in the fork suite. The only `shallow-routing` failures there are the two "suspends on data" rows.

### #2352: fix(app-router): revalidate trailing-slash rewrites (@james-elicx)

- Decision: `superseded`.
- Why: `buildAppPageCacheTags` strips the terminal slash so `_N_T_` tags match `revalidatePath()` (`server/app-page-cache.ts:191-194`). Config matching strips one trailing slash from compiled sources, which accept an optional trailing slash (`config/config-matchers.ts:523-525,585`). Fork suite: `app-dir/trailingslash/trailingslash.test.ts` passes 8/8, including both "should revalidate a page with generated static params" rows the PR targets.

### #2355: fix(app-router): hash RSC navigation queries (@james-elicx)

- Decision: `superseded`.
- Why: bc97bf68e "preserve valued RSC queries through routing (#2883)" added the branch's `tests/e2e/app-router/nextjs-compat/rsc-query-routing.spec.ts` and fixture `rsc-query-routing`. 13f9ccac0 (#4448) validates `_rsc` against the headers it was computed from. Fork suite: `rsc-query-routing.test.ts` passes 2/2.

### #2361: fix(app-router): honor basePath false rewrites (@james-elicx)

- Decision: `superseded`.
- Why: upstream merged #2362 (8fccb026e, "honor basePath opt-out rewrites"). `server/app-rsc-handler.ts:1198-1211` lets out-of-basePath requests through when middleware or any `basePath: false` rule exists, and passes that to `normalizeRscRequest` (`allowOutsideBasePath`, `app-rsc-request-normalization.ts:176,214`). In the fork suite, the PR's target "should redirect externally … outside the basePath" now gets past the request-count asserts. It fails later, at line 212 (server-action POST answered 303 instead of 200, with `x-action-redirect`). That is a separate server-action redirect issue, shared with the two "stream an internal server action redirect()" rows, and this PR does not touch it.

### #2364: fix(app-router): prefetch user Suspense shells (@james-elicx)

- Decision: `not-taken`.
- Why: the PR adds a request-local "prefetch-suspense-shell" mode that captures the first user `<Suspense>` fallback when `connection()` suspends. The branch models this differently: Cache Components static, App Shell and partial prefetch render modes (`server/app-rsc-render-mode.ts:1-60`, `server/app-page-static-shell-prefetch.ts`), plus the client policy in `shims/internal/app-route-prefetch-policy.ts:215-290`. The PR would duplicate and conflict with that model across `link.tsx`, `navigation.ts`, `headers.ts`, `app-page-render.ts` and others. Its targets still fail in the fork suite. `concurrent-navigations/mismatching-prefetch` (a `cacheComponents: true` fixture) never receives "Loading a...". `segment-cache/dynamic-on-hover` fails the other way, with the prefetch including "Static content in layout of dynamic page". Both need a fix inside the branch's static-shell model, not this mode. The author later withdrew the matching mapping on #2453 because structural first-Suspense extraction "do[es] not preserve the actual React partial shell".

### #2368: fix(app-router): supersede restored history traversals (@james-elicx)

- Decision: `superseded`.
- Why: its prerequisite #2363 is on the branch (cab6622ce). Popstate restores the snapshot synchronously under `flushSync` (`server/app-browser-entry.ts:565-617`). It aborts the active navigation in the approval callback (`navigationAbortCoordinator.abortActive()`, :3658) before any RSC traversal, so a live response cannot overwrite the restored tree. Fork suite: `interception-segments-two-levels-above` passes 3/3.

### #2373: fix(app-router): reuse retained interception history (@james-elicx)

- Decision: `superseded`.
- Why: popstate restores a retained snapshot before starting an RSC request (`server/app-browser-entry.ts:3651-3678`, via `historyController.restoreHistorySnapshot`). Fork suite: `interception-dynamic-segment.test.ts` passes 17/17, including "should handle repeated interceptions without 404".

### #2374: fix(app-router): support instant route prefetch shells (@james-elicx)

- Decision: `superseded`.
- Why: 47230ea1d "runtime prefetches for unstable_instant routes". `shims/link.tsx:568-574` downgrades `prefetch={true}` to automatic for routes with an `unstable_instant` config (`hasAppRouteInstantConfig`, `app-route-prefetch-policy.ts:365`). Build-time instant config is in `client/vinext-next-data.ts:36,67`. Fork suite: `prefetch-true-instant` passes the two rows the PR targets. The one failure is a v16.4.6 row ("does not downgrade the prefetch when the route only has instant, without a prefetch config"), which asks for less downgrading, not more. The PR is also stacked on a non-main base (`codex/fix-suspense-derived-prefetch`, the #2364 line).

### #2399: feat(web): compare deploy suite runs (@james-elicx)

- Decision: `not-taken`.
- Why: draft that only touches the upstream compatibility website (`apps/web`, an API route, a Worker `GITHUB_TOKEN`, wrangler config). This is repo infrastructure, with no runtime effect.

### #2438: fix(benchmarks): harden local profile capture (@james-elicx)

- Decision: `not-taken`.
- Why: draft whose diff is now empty (0 files). It was meant to change only `scripts/profile-vinext-dev-macos.sh`, a macOS profiling script for upstream. Not runtime code.

### #2446: fix(app-router): full prefetch static loading routes (@james-elicx)

- Decision: `superseded`.
- Why: the branch decides full versus shell prefetch in its own policy (`shims/internal/app-route-prefetch-policy.ts:224-290`: `isReusablePage`, `canPrefetchLoadingShell`, `rendersDynamically`, `cacheForNavigation`). That code has diverged from the PR's base. Fork suite: `app-dir/navigation/navigation.test.ts` passes 53/53, including the PR's own row, "navigating to a page with async metadata > shows a fallback when prefetch completed".

### #2447: fix(build): use npm RSDW for experimental React (@james-elicx)

- Decision: `not-taken`.
- Why: draft. The bonk review found a blocking parity bug: `blockingSSR` is left out of `needsExperimentalReact`, and the PR's tests even assert that it is excluded. Next.js 16.4.6 includes it (`packages/next/src/lib/needs-experimental-react.ts`). The aliases (`react-experimental-builtin`, `react-dom-experimental-builtin`) exist only in the Next.js monorepo test setup. The branch deliberately renders with the app's own React and warns when the flags need the experimental channel (`config/next-config.ts:2095-2115,2504-2520`; #2109, #4390). Its list already includes `blockingSSR`. Half of the PR is upstream deploy-suite CI wiring.

### #2448: fix(app-router): match prefetch false navigation parity (@james-elicx)

- Decision: `superseded`.
- Why: fork suite: `app-prefetch-false` passes 1/1, `app-prefetch-false-loading` 2/2, `segment-cache/no-prefetch` 1/1 and `use-router-bfcache-id` 10/10, which are the rows the PR and the maintainer's triage comments map to it. Related branch work: c28330909 "reuse a varying static shell for a navigation without a prefetch". A reviewer (NathanDrake2406) also noted that the PR leaves two `navigateClientSide` paths with different caller contracts.

### #2453: fix(app-router): recover mismatched prefetch rewrites (@james-elicx)

- Decision: `not-taken`.
- Why: the author withdrew it in a comment. The head is from July 2026 and DIRTY against main, and the "structural first-Suspense fallback extraction and broad payload replacement … do not preserve the actual React partial shell". The rewrite-recovery half is already on the branch through upstream 113c9db58 ("stop predicting an optimistic route after a rewrite answers it with another route", #4736), with `tests/e2e/app-router/nextjs-compat/mismatching-prefetch.browser.spec.ts`. In the fork suite, `mismatching-prefetch` still fails at the first stage: the reveal prefetch never contains "Loading a...". That is the same open gap noted under #2364, to fix inside the branch's Cache Components static-shell prefetch.

### #2454: fix(pages): preserve middleware rewrite navigation state (@james-elicx)

- Decision: `superseded`.
- Why: it was stacked on #2451, which is merged (8b122744e, "align middleware data prefetch caching"). The same author then landed the reworked version as bdc7703b5 "fix(pages): align middleware rewrite navigation (#2891)". That commit touches the same files: pages-client-entry, pages-dev-hydration, prod-server, worker-utils, pages-data-target, link, router, server. - Render-time router reads during a delayed commit (the PR's `pendingRouterSnapshot`): our branch publishes the snapshot before the render instead (`shims/router.ts:173` `commitRouterSnapshot()`, from 027d6d2bc #4749). - Query hydration for rewrites: `entries/pages-client-entry.ts:340-349` (`hasMiddleware || hasRewrites`).

### #2458: fix(app-router): support route tree prefetch inlining (@james-elicx)

- Decision: `superseded`.
- Why: its commit is part of the squash ebf8e5928 "avoid runtime route-tree prefetch sizing (#2467)", whose body lists "support route tree prefetch inlining". `server/app-route-tree-prefetch.ts`, `tests/app-route-tree-prefetch.test.ts`, `tests/e2e/app-router/nextjs-compat/prefetch-inlining.browser.spec.ts` and the whole `tests/fixtures/app-prefetch-inlining/` fixture are already on the branch.

### #2459: fix(app-router): preserve dynamic segment-cache navigation (@james-elicx)

- Decision: `superseded`.
- Why: the PR adds a regex-based "dynamic request API" scan of route sources plus `requiresDynamicNavigationRequest` / `prefetchDynamicShell` route flags and a `prefetch-dynamic-shell` render mode. Our branch has all of these by other means: - `requiresDynamicNavigationRequest`: `entries/app-browser-entry.ts:96,186` (b0367f144 #2450, bf2d7acce #2709). - Build-time `AppRouteDynamicRenderClassifier`: `rendersDynamically` in `shims/internal/app-route-prefetch-policy.ts:231-283`. - `APP_RSC_RENDER_MODE_PREFETCH_DYNAMIC_SHELL`: `server/app-rsc-render-mode.ts`, from 5343a3ff3 #2477, used at `shims/link.tsx:598-620`. - `segment-cache-basic` is ported in `tests/prefetch-cache.test.ts:3826`. The tsconfig alias additions only feed the PR's regex scanner.

### #2460: fix(app-router): align prefetch auto segment requests (@james-elicx)

- Decision: `not-taken`.
- Why: - Starting viewport prefetches immediately landed as 03f02177e (#2440). - Automatic loading-shell prefetches already send `Next-Router-Prefetch: 1` + `Next-Router-Segment-Prefetch` (`shims/link.tsx:625-636`). - The PR's remaining change sends `/_tree` instead of `1` on those requests. That would break our server: it classifies the loading-shell representation by `Next-Router-Segment-Prefetch === "1"` (`server/cacheability-manifest.ts:292-297`). Next.js `prefetch-auto.test.ts` only checks content (loading boundary in, dynamic content out), not this header value. - The `$$cache=` normalizer line is covered in the note at the top.

### #2461: fix(app-router): preserve active slots across segment-cache refresh (@james-elicx)

- Decision: `not-taken`.
- Why: draft, 1.6k lines over 23 source files that have since been restructured. Its core idea, sending the mounted-slot context with navigation, prefetch and server-action refresh requests, exists on our branch: `VINEXT_MOUNTED_SLOTS_HEADER` / `getMountedSlotsHeader` in link.tsx, app-router-navigation.ts, app-browser-entry.ts:1683, form.tsx, and `mountedSlotsHeader` in `server/app-server-action-execution.ts:218,445,2039`. Slot refresh identity is handled by 482fa2727 (#4279), 5bf6a6a6f (#4797) and a7515833b. The PR's extra `X-Vinext-Mounted-Slot-Active-Routes` header is a vinext-only mechanism.

### #2462: fix(app-router): honor segment cache staleness (@james-elicx)

- Decision: `superseded`.
- Why: - The same author's later 8e36c914e "honor client cache stale times (#2449)" covers it, plus 73f56ef3f (#2708) and eb7548076 (#4298). - Link prefetch dedupe against fresh visited responses: `shims/link.tsx:790` `hasNavigationFreshVisitedResponse`, defined at `shims/app-router-navigation.ts:1523`. - Staleness ports: `tests/app-visited-response-cache.test.ts:253` (per-page dynamic stale time), `tests/prefetch-cache.test.ts:2876,3506`.

### #2463: fix(app-router): prefetch root-param route trees (@james-elicx)

- Decision: `superseded`.
- Why: landed upstream as 8c1804d87 "prefetch root-param segment trees (#2856)". The PR's `tests/e2e/app-router/nextjs-compat/root-params-segment-prefetch.browser.spec.ts` came in with that commit, and the unit port is at `tests/link-navigation.test.ts:3968`.

### #2465: fix(app-router): schedule segment-cache prefetch phases (@james-elicx)

- Decision: `not-taken`.
- Why: - It introduces "route-tree"/"segment" Link prefetch modes and a 305-line `link-segment-prefetch-scheduler.ts`, plus 2k lines across app-page-cache/render/seed-cache/isr-cache. It never merged, and its modes do not exist on our branch (`LinkPrefetchMode` at `shims/link.tsx:221` is `disabled|auto|full|navigation|full-after-shell`). - Our branch has its own scheduling, which covers the hover and re-entry rows of Next.js `prefetch-scheduling`: - `shims/internal/app-prefetch-fetch-queue.ts` (4-slot low-priority queue, hover = high priority bypass) - the visible-link LIFO queue (link.tsx:1050-1206) - cancel/reschedule on leave or re-entry (cffccb6db #4180) - route-tree gating (`fetchRouteTreeGatedPrefetch`, link.tsx:836-870)

### #2473: fix(app-router): reuse force-stale full prefetches (@james-elicx)

- Decision: `superseded`.
- Why: - The second force-stale row ("during a full prefetch, read from bfcache") is eb7548076 (#4298), ported in `tests/prefetch-cache.test.ts:451` and `tests/link-navigation.test.ts:3378`. - The first row ("don't request segments that have a pending full prefetch") is handled by navigation consuming pending prefetch entries (`shims/app-router-navigation.ts:701-704`, in-flight handoff at :2160). - The PR's other pieces target code that no longer exists: the `default-global-error-render.tsx` SSR shell for a create-next-app dev 500, and the mounted-slot `_rsc` fallback scoping in the old `app-visited-response-cache`. The `$$cache=` line is covered in the note at the top.

### #2474: fix(app-router): vary segment prefetches by accessed params (@james-elicx)

- Decision: `superseded`.
- Why: our branch implements varyParams its own way: - d5e113e26 "reuse a prefetched static shell across the params it didn't read" (`X-Vinext-Vary-Params`, `shims/internal/app-static-shell-vary-params.ts`) - c28330909 (varying shell reused for a navigation) - 1c3f4f0d5 (search params left to CC shell holes) - be54036bb (generated path's App Shell with its params) The PR's `rsc-reference-validation-compat.ts`, `default-global-error-document.tsx` and its prefetch-metadata pipeline are against code we replaced.

### #2476: fix(app-router): reuse runtime segment prefetch payloads (@james-elicx)

- Decision: `not-taken`.
- Why: a 5-line change, `cacheForNavigation: mode === "segment"`, stacked on #2465's "segment" mode, which does not exist on our branch (`shims/link.tsx:221`). Runtime prefetch request kinds are already aligned with Next.js by f64d88277 ("send App Shell and runtime prefetches as Next.js does"). Partial and instant prefetch reuse goes through `resolvePartialAppRoutePrefetch` (link.tsx:555-575).

### #2492: perf:document only router runtime (@TheAlexLichter)

- Decision: `not-taken`.
- Why: a production-bundle optimization. It rewrites `next/link` client references to a document-navigation shim when build analysis proves no client code needs router state. That is not Next.js behaviour (Next.js always ships its router), and it changes navigation semantics (full document loads). None of its files exist on our branch (`shims/link-document.tsx`, `server/app-browser-islands-entry.ts`), and `rsc-client-reference-loaders.ts` has changed since. Upstream had no review or activity after 2026-07-03.

### #2503: perf(app-router): lazy load full router helpers (@TheAlexLichter)

- Decision: `not-taken`.
- Why: draft whose whole body is "(testing ci)". It is a bundle-splitting experiment on `link.tsx`, `navigation.ts` and `app-browser-entry.ts`, which have been rewritten since (the prefetch cache now lives in `shims/app-router-navigation.ts`). No parity change.

### #2537: fix(app-router): cache default static pages (@james-elicx)

- Decision: `superseded`.
- Why: 64a60c34c "default static and SSG routes to revalidate = false (#3452)" by the same author does this. Config-less static-eligible routes are stored indefinitely, and dynamic bailouts still demote them (`isStaticEligible` in `server/app-page-cache-finalizer.ts:70-334`). `revalidate === false` is serialized as `false` (JSON-safe), and `server/isr-cache.ts:176` treats `false`/`Infinity` as having no expiry, so the PR's `0xfffffffe` sentinel is not needed.

### #2546: refactor(config): evaluate native Vite tsconfig paths (@james-elicx)

- Decision: `not-taken`.
- Why: the PR calls itself an "intentionally red draft to evaluate" removing the materialized tsconfig aliases. Our branch kept and extended them: - f7d19b1da #4899, fd0b86614 #4381, 6d393c1f5 #4213, 7418c6530 #4900 - native `tsconfigPaths` is turned on alongside them (`index.ts:3920-3945`) - aliases stay materialized so `import.meta.glob` and dynamic imports see them (`config/next-config.ts:1311-1348`)

### #2554: fix(image): preserve middleware ordering for source requests (@james-elicx)

- Decision: `superseded`.
- Why: the same author landed this as 5da8bfbeb "fetch local image sources through middleware (#3937)" (anonymous GET through the application pipeline, recursion rejected) and 8ba6bcada "admit Workers App Router image requests through middleware (#3890)". - Recursion check: `server/image-optimization.ts:472-473`. - Worker path: `server/worker-image-optimization.ts:3` (fetchInternalImage semantics). - Upstream marks the PR CONFLICTING.

### #2555: fix(rewrites): preserve external destination path prefixes (@james-elicx)

- Decision: `superseded`.
- Why: - 81f81e273 "keep has captures inside a rewrite destination path like Next.js (#4440)" escapes dot segments that a param is in or next to (`.` → `%252E`, `%2e` → `%252e`), so an external destination keeps its path prefix while the destination's own dot segments still resolve. Code: `config/destination-params.ts:86-147` (`DOT_SEGMENT_RE`). Tests: `tests/shims.test.ts:17650-17700`. - The PR's other piece, warming the rewrite target's loader after a Pages data prefetch, is already in `shims/internal/pages-data-target.ts:296-317` (`prefetchMiddlewareRewriteLoader`). - The bot's reviews on the PR flagged its unit tests as asserting inputs the pipeline never produces. Tally: 20 PRs. superseded 10 (#2454, #2458, #2459, #2462, #2463, #2473, #2474, #2537, #2554, #2555); integrate 3, all needing a rewrite (#2456, #2464, #2475); tests-only 0; not-taken 7 (#2460, #2461, #2465, #2476, #2492, #2503, #2546).

### #2986: test(workerd): reproduce stacked content-encoding decode gap (@james-elicx)

- Decision: `not-taken`.
- Why: draft adding only a framework-free `repros/workerd-stacked-content-encoding/` Workerd repro for the Workerd team ("no vinext... involved"). No `repros/` dir on our branch and no vinext code touched.

### #3003: chore(deps): bump ask-bonk/ask-bonk/github d00cbcf -> 5d4fe8f (@app/dependabot)

- Decision: `not-taken`.
- Why: upstream CI-bot workflows. Ours pin other SHAs (`bigbonk.yml:52` james-elicx fork 8b31f5a, `bonk.yml:40` and `nextjs-tracker.yml:126` Cloudflare-Studio 2c20fe3), not d00cbcf. Upstream-repo infra.

### #3063: perf(server): avoid base64 fallback for split UTF-8 Flight chunks (@sunflower0305)

- Decision: `superseded`.
- Why: `packages/vinext/src/server/app-ssr-stream.ts` `createChunkDecoder` (~:327-365) carries an incomplete trailing character into the next chunk (`utf8CompleteEnd`, `carry`, `missing`), splits per line for mixed text/binary, and only base64s at an embed flush/EOF. Tests: `tests/app-ssr-stream.test.ts:493` "embeds a character split across chunks as text", :1062, :436 (BOM). Different design from the PR's streaming TextDecoder; same outcome.

### #3070: fix(metadata): encode metadata social image URLs (@NriotHrreion)

- Decision: `superseded`.
- Why: `packages/vinext/src/shims/metadata.tsx:1163-1168` `resolveSocialImageUrl` parses absolute strings with `new URL()` and returns `.href` (percent-encoded) and joins relative ones to metadataBase; mirrors Next's resolveUrl. The PR's base (`resolveMetadataUrl` returning raw) no longer exists here.

### #3071: fix(metadata): prevent layout title template from applying to the same route-layer page (@NriotHrreion)

- Decision: `superseded`.
- Why: bc096b072 "match Next.js's title template rule (#4346)" and 6106008e1 (#4349). `app-page-head.ts` ~:1519-1535 merges with a `stashed` parent (Next's "skip leaf layout and leaf page" in resolve-metadata.ts accumulateMetadata). Test `tests/nextjs-compat/metadata.test.ts:60` "should not apply a layout's title template to the page beside it".

### #3076: feat(typegen): support the stable typedRoutes config option (@LukeHalby)

- Decision: `superseded`.
- Why: c4feca486 "feat(typegen): generate typed links for typedRoutes" (issue #3075 `fixed` in `reference-pr/issues.md:78`). `typegen.ts:23-106` writes `link.d.ts` and the `next-env.d.ts` import; `check.ts:308,383` report `typedRoutes` and `experimental.typedRoutes`. Possible optional follow-up: compare the PR's Pages Router API-route URL divergence and hybrid `disableAppRouter` typegen exclusion against ours (not checked line by line).

### #3089: feat(cloudflare): probe route cacheability before CDN warming (@james-elicx)

- Decision: `not-taken`.
- Why: draft, 100 files, explicitly "for design review"; adds an opt-in two-stage deploy. 29 of its files do not exist on our branch (cache-components-platform-io, config-cache-safety, middleware-cache-safety, cacheability-manifest-module...), and our branch already carries its own cacheability probe/warm stack (#3091/#3092/#3103 ancestors, `packages/cloudflare/src/cacheability-probe.ts`, `cdn-warm.ts`). Revisit only if it lands upstream.

### #3123: feat(rsc): remove hard RSDW requirement (@james-elicx)

- Decision: `not-taken`.
- Why: draft, 67 files; makes `react-server-dom-webpack` optional via plugin-rsc's vendored runtime. Our branch still requires it (`packages/vinext/package.json:265,276` `^19.3.1`, with our own React-floor work 90c32f802, 6455b2913) and has diverged in index.ts/init/check. Large design change, not a Next.js parity item; revisit if it merges upstream.

### #3190: refactor(build): share worker stage plumbing (@james-elicx)

- Decision: `not-taken`.
- Why: draft pure refactor ("without changing stage protocols"), 24 files; `response-stage-contract.ts` and `worker-request-stage.ts` are new and the touched entries/stage files have drifted on our branch. No behavior to gain; would only create conflicts.

### #3193: chore(deps): bump changesets/action 1.9.0 -> 2.1.2 (@app/dependabot)

- Decision: `not-taken`.
- Why: upstream release workflow (`.github/workflows/release.yml:49` pinned to v1.9.0). Major bump renames inputs (`commit-mode` -> `push-with-git-cli`, explicit `github-token`); upstream publishing infra we don't run.

### #3226: fix(resolve): don't let a user resolve.extensions override shadow framework-internal entries (@AhmedElBanna80)

- Decision: `superseded`.
- Why: 165397c76 (cherry-pick, issue #3222 `fixed` in `reference-pr/issues.md:199`), and `packages/vinext/src/index.ts:5747-5766` already has the Nitro guard (`hasNitroPlugin && name === "nitro"` keeps Vite defaults; app list kept elsewhere via `buildViteResolveExtensions`/`normalizeViteResolveExtensions`). Note: our fix also appends `.mjs/.js/...` at lowest precedence, a superset of the PR's Nitro-only guard.

### #3233: fix(server): fall back to a passthrough when console.createTask is inert (@JamesbbBriz)

- Decision: `superseded`.
- Why: 7520f6f4a (same title), plus 1fad7b932 and c1bf74d96. `packages/vinext/src/server/server-globals.ts:51-105` `disableInertCreateTask`/`clearCreateTask` probe `task.run()` and remove an unusable implementation; tests in `tests/edge-globals.test.ts:171+`. Issue #3234 `fixed`.

### #3235: fix(dev): keep server-resolved packages out of every dep optimizer (@JamesbbBriz)

- Decision: `superseded`.
- Why: 2c4d6cead (issue #3236 `fixed`). `packages/vinext/src/index.ts:5388-5400` and :5515 exclude `serverExternalPackages` from the rsc/ssr/client optimizers with the same `file-type` rationale; `tests/build-optimization.test.ts:735-773` covers rsc/ssr. Pages Router/Cloudflare worker env coverage not individually verified.

### #3237: fix(image): stop forcing object-fit on fill images (@JamesbbBriz)

- Decision: `superseded`.
- Why: 3da88a1af "fix(image): stop forcing object-fit on fill images" (reapplied by hand from #3237 onto `image-props.ts` `getFillStyle`; `shims/image.tsx:175-190` only passes the legacy `objectFit` prop through).

### #2081, fixes #1964: static routes ahead of infix-dynamic routes in linear scan

- Decision: `integrated`.
- Commit: c18754ccc (author kept).
- Why: applied cleanly. `routePrecedence` could score a dynamic route with infix-static segments below a static route, and `findRouteManifestRouteByMatchedUrl` returns the first match. Its two `tests/route-sorting.test.ts` cases came with it (the first fails without the fix).

### #2567: fix(pages): clear fallback route params before hydration (@james-elicx)

- Decision: `superseded`.
- Why: our branch already does it. `server/pages-page-handler.ts:1428-1440` applies the SSR context with `query: {}`, `navigationIsReady: false`, `isFallback: true`. `server/pages-page-response.ts:320-322` serializes `query: options.isFallback === true ? {} : options.params`. The client has the `_h: 1` hydration replace (`shims/router.ts:393, 3391, 3453`), which commits the concrete params. `tests/e2e/pages-router-prod/isr-query-context.browser.spec.ts` already covers the hydration side.

### #2570: fix(pages): normalize repeated request slashes (@james-elicx)

- Decision: `superseded`.
- Why: `server/open-redirect.ts:35-115` (`getRepeatedSlashRedirect`, `sendRepeatedSlashRedirect`) gives the Next-style 308 for repeated slashes and backslashes and 404 for encoded delimiters. `server/request-pipeline.ts:80-125` (`guardProtocolRelativeUrl`) covers the Worker path, and `index.ts:8131` the dev path. Also ad26da9ac. Its doc comment describes `//` to `/` and `/\evil.com` handling.

### #2581: fix(actions): validate progressive action references (@james-elicx)

- Decision: `superseded`.
- Why: `server/app-server-action-execution.ts:315-335, 1296-1330` reads the action id from `$ACTION_ID_`/`$ACTION_REF_` fields before decoding (`readBoundProgressiveActionId`) and answers a malformed reference with `createActionNotFoundResponse`, then validates it with `validateActionReferences`. `createRouteServerManifest` (line ~345) scopes the manifest React resolves through to the route. `plugins/rsc-reference-validation-normalizer.ts` exists already (2256fdd53, #2480). This is the Next.js `areAllActionIdsValid()` order.

### #2582: fix(cache): verify edge cache eligibility before response (@james-elicx)

- Decision: `superseded`.
- Why: our branch replaced this area with its own cacheability admission design: `server/cacheability-request.ts` (`finalizeWorkerCacheabilityAdmission` reads `state.finalResponseVetoReason` after the body is captured), `server/cacheability-limits.ts` (`CACHEABILITY_ADMISSION_RESPONSE_BODY_LIMIT`, probe timeout), plus `cacheability-manifest.ts`. Late-dynamic streamed responses are covered with a bounded, fail-closed path (see the #4960 entry in `reference-pr/community-prs.md`, 8abb13fc6). The PR's files (`packages/cloudflare/src/cache/cdn-adapter.runtime.ts`, `app-page-cache-finalizer.ts`) were rewritten here (e.g. 86afc1105, 35af79106). Not worth porting.

### #2584: fix(app-router): isolate query-dependent ISR HTML (@james-elicx)

- Decision: `superseded`.
- Why: `server/app-page-render.ts:198-203, 672-700` has the cache-candidate model: SSR `useSearchParams()` is gated until the render is known dynamic, and the render dynamic latch (`isRenderDynamicLatched`) makes a client page that reads its query dynamic. The finalizer checks "searchParams not proven unread" before every write (`app-page-cache-finalizer.ts:488, 630, 663`; `app-page-cache.ts:717`). Tests: `tests/app-router-production-server.test.ts:833` (dynamic-error client search params) and `tests/e2e/cacheability-components/client-search-params.spec.ts`. Stacked on #2582, which we do not take.

### #2585: fix(app-router): isolate interception cache variants (@james-elicx)

- Decision: `superseded`.
- Why: our branch has a different and stricter design. HTML requests never carry a source (`server/app-rsc-handler.ts:2090-2095`: "Only RSC requests authorize a source"), and an unverified raw header sets `bypassInterceptionContextCache` so it never reaches shared caches (`app-rsc-handler.ts:2123`, finalizer `app-page-cache-finalizer.ts:399-413`). Cache keys use `appIsrRscKey` (`isr-cache.ts:616-660`) with `source:`, `selector:`, `slots:` parts, and the selector id must be a graph-owned identity (`app-rsc-handler.ts:2113-2121`). Keying on the raw context is deliberate (comment at `isr-cache.ts:617-619`), so the PR's canonicalization (`normalizeInterceptionContextPathname`) would conflict with it. The `app-interception-context-header.ts` file exists already. Stacked on #2582.

### #2589: fix(config): preserve destination path boundaries (@james-elicx, draft)

- Decision: `not-taken`.
- Why: it is a draft, and its own comment calls the encoding of condition captures "an intentional defense-in-depth divergence from Next.js's raw prepareDestination substitution". Our branch follows Next.js here. `config/destination-params.ts:43-180` already substitutes redirect params verbatim and rewrite params per Next, and `substituteRewritePath` handles dot-segment traversal in absolute destinations. The PR's target function (`substituteDestinationParams` inside `config-matchers.ts`) no longer exists there.

### #2642: chore(ci): update changesets github token (@james-elicx, draft)

- Decision: `not-taken`.
- Why: draft, empty body, only `.github/workflows/release.yml` of the upstream repo. Not our release flow.

### #2665: fix(server): stop reporting client-aborted renders through onRequestError (@jlucaso1)

- Decision: `superseded`.
- Why: `server/app-render-abort-error.ts:17-60` (`createRenderStreamCancellation`) recognizes React's "The render was aborted by the server without a reason." and the cancel reason itself. It is wired into the RSC render stream (`server/rsc-render-stream.ts:13-36`) and the SSR handler (`app-ssr-entry.ts:839-888`). `server/app-rsc-errors.ts:155` skips `isAppRenderAbortError`, and `server/node-response-signal.ts` has `ResponseAborted`. So the reported #2664 case is handled.

### #2711: fix(dev): preserve public asset conditional requests (@Boyeep)

- Decision: `not-taken`.
- Why: it rebuilds sirv's dev ETag identity (an in-memory public-file index, symlink and case/Unicode alias handling, watcher refresh) so equivalent weak/strong `If-None-Match` validators return 304 in `vite dev`. That is a Vite/sirv quirk, not Next.js behavior, and no dev-public-etag code exists on our branch (`index.ts` has no `If-None-Match` handling). The complexity is high for a dev-only 200-vs-304 difference. The PR's one e2e change (`pages-router/script.spec.ts`) is unrelated churn.

### #2759: refactor(tests): import test globals from `vite-plus/test` (@shulaoda, draft)

- Decision: `not-taken`.
- Why: draft; the diff is only `AGENTS.md` and `vite.config.ts` (a lint rule to enforce an upstream test-import convention). Our branch still has files importing from `"vitest"` (e.g. `tests/layout-owned-global-css.test.ts`, `tests/prepare-navigation.test.ts`), and a lint rule would fail them. Repo hygiene for upstream only.

### #2777: fix(pages): preload dev hydration modules (@james-elicx)

- Decision: `not-taken`.
- Why: it is stacked on #2775, which is not in this batch, and it states it only fixes six upstream `examples/pages-router-complex` Playwright tests that expose controls before dev hydration finishes. Our dev hydration (`server/pages-dev-hydration.ts`) still imports the initial modules dynamically in the inline script, so the root cause exists here, but it only affects dev-time timing, not Next.js parity. The change is large, needs adapting (22 files, rewrites `pages-asset-tags.ts`, `pages-client-assets.ts`, `link.tsx`, `router-state.ts`) and conflicts with our own dev hydration/asset code (e.g. 5f3eb71db, bdc7703b5).

### #3239: feat(init): onboard MDX and Tailwind v4 apps on first build (@JamesbbBriz)

- Decision: `not-taken`.
- Why: the MDX half is already there: `packages/vinext/src/utils/project.ts:654-655` adds `@mdx-js/rollup` when `info.hasMDX`. The Tailwind half moves v4 apps from PostCSS to `@tailwindcss/vite` plus generated `tailwindcss()` config edits. Next.js scaffolds Tailwind v4 through `@tailwindcss/postcss` (the PR body says so), and our branch keeps that path (`init.ts:197-303`, with the Turbopack-loader case writing a `postcss.config.mjs`). Vite already reads `postcss.config`, so v4 apps work without the extra plugin. The PR is ~3.8k lines of init code-rewriting (CJS/ESM interop matrix) and does not apply (`git apply --check` fails in init.ts, init-cloudflare.ts, utils/project.ts).

### #3250: fix(cloudflare): use native worker module identity (@james-elicx)

- Decision: `not-taken`.
- Why: swaps our emitted-module-identity approach (`plugins/import-meta-url.ts`, from b653aaf52 and c107079ad) for the workerd `new_module_registry` compat flag. That is a Cloudflare runtime-policy change: every generated, migrated and example wrangler config would have to add the flag. It is not Next.js behavior. Our `init-cloudflare.ts` only sets `nodejs_compat`. The PR removes the sentinel/filename-resolver code our branch still builds on, and it does not apply (index.ts, init-cloudflare.ts, import-meta-url.ts, README, snapshots).

### #3299: test(cache): add App Router Response Store load harness (@james-elicx)

- Decision: `not-taken`.
- Why: draft that adds only an example load-test app and runner under `examples/response-store-demo/load-test/`. It needs a real Cloudflare deployment and is not Next.js parity.

### #3307: feat(cache): support custom configured cacheLife profiles (@NriotHrreion)

- Decision: `superseded`.
- Why: `packages/vinext/src/utils/cache-life-profiles.ts` (BUILT_IN_CACHE_LIFE_PROFILES, `resolveCacheLifeProfiles`), `config/next-config.ts:853` and `:2254`/`:2750`, which handle top-level and legacy `experimental.cacheLife`. Commit 1304df9af "fix(cache): support custom cacheLife profiles from next.config (#4398)". Our version follows Next's `assignDefaultsAndValidate` rules (only `default` gets filled, other profiles keep gaps). The PR fills gaps on every profile, which differs from Next.

### #3309: feat(response-store): clean up retired version metadata (@james-elicx)

- Decision: `not-taken`.
- Why: draft. It adds a `vinext-cloudflare cleanup-response-store` CLI plus a `ResponseStoreAdmin` entrypoint. This is Cloudflare Response Store ops tooling, not Next.js behavior. Our branch has no `cleanup-response-store` or `ResponseStoreAdmin`, and the PR touches pnpm-lock.yaml and package.json, so rebasing it is costly for little parity gain.

### #3315: fix(cache): round-trip Infinity revalidate in kvDataAdapter (@snhsish)

- Decision: `superseded`.
- Why: our KV adapter already round-trips it. `packages/cloudflare/src/cache/kv-entry.ts:58-72` encodes `Infinity` as `false`/string, and `kv-data-adapter.runtime.ts:633-660` (`validateCacheEntry`) accepts `revalidate === false` and restores `Infinity`. Commit 3bd41534f and 1304df9af reshaped this code. The PR's `null` tolerance for legacy beta.9/beta.10 rows is not handled. It is an edge case, so tests-only is optional.

### #3323: fix(create-vinext-app): detect package manager versions via cmd.exe on windows (@NriotHrreion)

- Decision: `superseded`.
- Why: `packages/create-vinext-app/src/index.ts:408-420`. `getPackageManagerVersion` reads the version from `npm_config_user_agent` first, then runs `spawnSync(pm, ["--version"], { shell: platform === "win32" })`, which reaches `.cmd` launchers. Commit f3ea71aa1 also writes `packageManager` only when a version is known. The PR's cmd.exe approach is an alternative to `shell: true` with the same effect.

### #3390: fix(cache): share query-independent response entries (@james-elicx)

- Decision: `not-taken`.
- Why: draft, 84 files, with a `cache-query-parity-plan.md` committed at the repo root. It reworks Cloudflare Workers Cache / Response Store / KV query-key sharing around a new cacheability manifest. Our branch already has its own query-proof system (`server/cache-proof.ts`, `hasQueryInvariantRenderProof`, `app-page-cache.ts:575-590`, commit 97638af53). The PR conflicts with those internals. It is Cloudflare cache policy, with no single Next.js behavior to port.

### #3423: fix(resolve): pick the require export condition for bundled server dependencies (@AhmedElBanna80)

- Decision: `superseded`.
- Why: the reported case (`require("lib-cjs")` from a Server Component under Nitro) lands in the rsc environment. Our commit 4711ced3c (the #3424 change, below) sets `resolve.noExternal: true` there (`index.ts:5354`), so Vite's resolver already returns the real file and `plugins/require-condition-resolution.ts` picks the `require` target. The PR's extra fallback (re-resolve with `noExternal` when an env externalizes, plus transitive-externals meta and serverExternalPackages carve-outs) would only matter for other externalizing environments under Nitro. The source files apply cleanly (`git apply --check` only fails on `tests/cjs.test.ts`), so this is optional if a ssr-env case shows up. Its tests `tests/require-condition-resolution.test.ts` could be reviewed for `tests-only`. Not needed now.

### #3424: fix(nitro): bundle RSC dependencies so the react-server export condition applies (@AhmedElBanna80)

- Decision: `superseded`.
- Why: reapplied by hand in 4711ced3c ("fix(nitro): bundle RSC dependencies so the react-server export condition applies", Co-Authored-By the author) at `packages/vinext/src/index.ts:5354`, with `tests/nitro-rsc-bundling.test.ts`.

### #3429: fix(dev): serve public files reached through rewrites in App Router dev (@AhmedElBanna80)

- Decision: `superseded`.
- Why: merged in 49f3ff053 "Merge PR #3429 (AhmedElBanna80): serve public files reached through rewrites in App Router dev". `server/dev-static-file-server.ts` and `server/dev-static-file-signal.ts` already exist on our branch.

### #3466: fix(standalone): default NODE_ENV to production in generated server.js (@reginaldalfret)

- Decision: `superseded`.
- Why: the generated server.js (`build/standalone.ts:682`) calls `startProdServer`, which defaults `NODE_ENV` to production before React loads (`server/prod-server.ts:1700-1708`; the comment names "the generated standalone server.js"). `seed-cache` is imported lazily for the same reason (`prod-server.ts:1913-1918`). The PR's `process.env.NODE_ENV ??= "production"` plus dynamic import in server.js is therefore redundant. Optional: its `tests/standalone-build.test.ts` case that checks `NODE_ENV` at module init of the fake prod-server (`git apply --check` passes cleanly, but the generated file shape differs, so that test would need adjusting).

### #3473: fix(app-router): classify intercepted routes by their intercepting tree (parked, outside the stack) (@james-elicx)

- Decision: `not-taken`.
- Why: the body says "Parked, not part of the ISR query-cache stack": about +7.1k lines (2k source, 5k tests), too large to review, removed from stack #3482, kept open only as a record. It is a draft stacked on #3465, so `gh pr diff` returned no usable patch here. The author says it should be split into small PRs if picked up. Revisit if intercepted-route cache config parity (segment config of the intercepting tree) is wanted. Our branch passes `interceptionContext`/`interceptionId` into the cache key (`server/app-page-cache.ts:529-530`) but I did not verify the segment-config classification.

### #3516, fixes #3483: -HOLD fix(build): resolve optimized cross-package imports from their barrels (@james-elicx)

- Decision: `adapted`.
- Commit: c0f645ee4 (the PR's optimize-imports change with its tests).
- What it does: optimizePackageImports follows extensionless and cross-package pnpm re-exports through `\0vinext:optimized-import:` ids and a narrow `resolveId`, so a radix-ui barrel no longer re-resolves in a loop (#3483).
- Left out: the real-Radix Playwright e2e (`cloudflare-encoded-paths/radix.spec.ts`) and its lockfile/playwright.config hunks.

### #2870: fix(app-router): support cached navigation stages (@james-elicx)

- Decision: `not-taken`.
- Why: Draft, 6147 lines, 48 files. `git apply --3way --check` conflicts in about 25 src files (app-browser-entry, app-browser-state, app-elements-wire, app-rsc-entry, next-config, report.ts, ...). It builds a `staticStage`/`runtimeStage` client cache on top of upstream's Aug 2026 router. Our branch has no `staticStage`/`runtimeStage` anywhere, but it implements the prefetch side its own way: `unstable_instant` runtime prefetches (47230ea1d), App Shell/runtime prefetch headers (f64d88277), `prefetch` segment config (e19bb407b), `app-page-static-shell-prefetch.ts`, `app-visited-response-cache.ts`. `unstable_instant` build-time validation already exists in `plugins/app-segment-config-validation.ts:16`.

### #2871: fix(navigation): align segment cache basic prefetch behavior (@james-elicx)

- Decision: `not-taken`.
- Why: Adds a new Link prefetch scheduler (`link-segment-prefetch-scheduler.ts`), client reuse manifests and optimistic-commit modules. Conflicts in navigation-runtime, app-browser-entry, app-browser-visible-commit, app-optimistic-routing, app-page-render, navigation-planner. Our branch already has its own prefetch queue with priority, promotion and cancellation (`shims/internal/app-prefetch-fetch-queue.ts`), `app-prefetch-setup.ts`, and has reworked mounted layouts/slots (6a95277a9, 4cda563f3, e69034c9d). Same-hash refresh and optimistic routing live in code that has since diverged.

### #2873: fix(app-router): preserve active slots across segment-cache refresh (@james-elicx)

- Decision: `not-taken`.
- Why: Draft. The Next.js test it targets, `test/e2e/app-dir/segment-cache/refresh/segment-cache-refresh.test.ts` in 16.4.6, is `describe.skip` ("Disabled because too flaky"). Our branch refreshes with its own mechanism (`server/app-browser-supplemental-refresh.ts`, kept-branch refetch in `app-browser-entry.ts` around lines 717-770) and sends mounted slots via `app-mounted-slots-header.ts` (hashed tokens, e3a631c7b). The PR adds a second `x-vinext-mounted-slot-active-routes` header on top of the older mounted-slots scheme. Conflicts in 12 files.

### #2879: fix(app): preserve next/dynamic CSS cascade order (@james-elicx)

- Decision: `superseded`.
- Why: `reference-pr/issues.md` #1515: our deploy suite has `app-dir/next-dynamic-css` 4/4 and Pages 2/2. Fix came from the merge of PR #2232 (d24016fb4, 6633c6a0c "preserve dynamic CSS cascade order", `plugins/layout-owned-global-css.ts`) plus e3edf0106, 155611a23, f12abd748. The PR fixes the same four test names with a different, much larger design (global CSS ownership, CSS-order manifests, 51 files). It conflicts in client-build-config, lazy-chunks, build-optimization tests, lockfile.

### #2884: fix(build): support fetched import-meta assets (@james-elicx)

- Decision: `not-taken`.
- Why: Same content as part of #2978, which says "Supersedes #2893 and #2884". The gap is real: `plugins/og-assets.ts` only inlines `fetch(new URL(...)).then(res => res.arrayBuffer())` for OG fonts, and `plugins/import-meta-url.ts` has no fetched-asset inlining, so `test/e2e/edge-compiler-can-import-blob-assets` (`fetch(new URL('../../src/text-file.txt', import.meta.url))` in an edge API route; text, image and node_modules cases) has no handler on our branch. Take it through #2978, not this PR (conflicts in `index.ts` and `vite.config.ts`; `og-assets.ts` applies cleanly).

### #2889: test(compat): defer next/head serialization whitespace (@james-elicx)

- Decision: `superseded`.
- Why: the PR defers a failing `next-head` test because of whitespace between head tags. Our branch fixes that behavior: 376dcef7f "serialize adjacent head tags without whitespace nodes (#3391)" and d1fb2ebf5 "keep charset first in custom document heads (#2909)". `reference-pr/issues.md` #3216: deploy suite `e2e/next-head/index.test.ts` 5/5. Marking the suite deferred would be wrong here. It also edits upstream's `apps/web` compatibility page only.

### #2890: test(compat): cover Worker import conditions (@james-elicx)

- Decision: `not-taken`.
- Why: premise is obsolete on our branch. Exact `test/e2e/import-conditions` is fixed by cf80a1f8f (`plugins/edge-runtime-conditions.ts`, per-importer Edge conditions), with `tests/import-conditions-edge-runtime.test.ts` as a port. `community-prs.md` #1396 already records why `worker`/`workerd` condition emulation is not Next.js behavior. The PR adds a `worker`/`workerd` fixture package and spec for the Cloudflare app and re-classifies the suite as `needs-vite-equivalent`. Conflicts in `suite-support.ts`, the cf-app-basic middleware and the workers spec.

### #2892: test(worker): prove Vite-equivalent Web Worker parity (@james-elicx)

- Decision: `superseded`.
- Why: Worker URL base preservation is in `plugins/import-meta-url.ts` (`isImportMetaUrlBaseNode`, around lines 1000-1015, the `"" + import.meta.url` form). Dynamic image imports in Worker graphs get `StaticImageData` from `plugins/worker-image-imports.ts`. The Next.js worker port is `tests/e2e/nextjs-worker` (fixture + `worker.spec.ts`, c2362842c "support deployed web worker graphs (#2314)"). The PR's provenance snapshots and `suite-support.ts` accounting are upstream-reporting infrastructure, and its fixture is a second copy of what we have.

### #2893: fix(build): bundle relative URL-based dynamic imports (@james-elicx)

- Decision: `not-taken`.
- Why: the failing `react-version` test (`pages-api-edge-url-dep.js`: `import(new URL('./style.css', import.meta.url).href)`) passes on our branch: `issues.md` #1346 "react-version 5/5" in fork run 46426772451. The PR's remaining value (a React export-condition Playwright spec on cf-app-basic) is test coverage only; #2978 consolidates it. Conflicts in `import-meta-url.ts`, `compatibility-support.test.ts`, `import-meta-url.test.ts`.

### #2946: fix(check): match @next/third-parties by package name (@ting-hong-shieh)

- Decision: `not-taken`.
- Why: the PR moves an `unsupported` entry ("third-party script optimization not implemented") to `LIBRARY_SUPPORT` so `vinext check` reports it. On our branch the claim is false: `next/script` is implemented, and `reference-pr/issues.md` #1219 fixed `@next/third-parties/google` `GoogleAnalytics` (`plugins/cjs-use-client.ts`, test `tests/app-cjs-use-client-cloudflare-dev.test.ts`). Merging would warn users of a package that works. The dead entry `next/third-parties/google` at `check.ts:156-159` is unreachable (the scanner only collects `next/...` specifiers) and could be deleted in a tiny cleanup, or replaced by a `supported` entry in `LIBRARY_SUPPORT`.

### #2975: fix(init): stabilize Pages Cloudflare output path (@james-elicx)

- Decision: `superseded`.
- Why: issue #2965 is fixed differently in `init-cloudflare.ts:1674-1700` (`generatePagesRouterViteConfig`): for `legacyWrangler`, `cloudflare({ viteEnvironment: { name: "ssr" } })` plus `environments.ssr.build.outDir = "dist/server"`, with the comment citing #2965. The default (non-legacy) scripts are `vite preview` and `vinext-cloudflare deploy` with no `--config` (`init.ts:370-390`), so they never point at `dist/server`. The PR keeps the derived environment name and resolves it from the Wrangler config instead; different design, tests are not portable. Gap it covers that we do not: migrating an existing bare `cloudflare()` in a user's Pages `vite.config` (our `cloudflarePluginExpression` only affects newly added plugins). Conflicts in `init-cloudflare.ts` and `init-cloudflare.test.ts`.

### #2980: refactor(build): add in-house CommonJS transform (@james-elicx)

- Decision: `not-taken`.
- Why: draft refactor foundation (stack parent of #2981). Our branch still depends on `vite-plugin-commonjs` (`index.ts:487`, `package.json:250`) behind large local wrappers (index.ts:3011-3110) and many CJS interop fixes (`cjs-use-client.ts`, `cjs-default-import-interop.ts`, 846f5d107, 4ce269546, 463e3ca6a). The extensionless patterned dynamic-require case it ports is already served by `plugins/extensionless-dynamic-import.ts`. Conflicts in `ast-utils.ts`, `cjs.test.ts`, `plugin-utils.test.ts`.

### #2981: refactor(build): remove vite-plugin-commonjs (@james-elicx)

- Decision: `not-taken`.
- Why: draft, stacked on #2980 (targets its branch). Removes the dependency we still use through the local wrappers in `index.ts`; conflicts in `package.json`, `pnpm-lock.yaml`, `ignore-dynamic-requests.ts` and `index.ts`/`commonjs.ts` do not match our tree. Same reason as #2980.

### #2984: fix(fetch-cache): decode residual stacked compression on Workers (@james-elicx)

- Decision: `not-taken`.
- Why: draft. Works around an open workerd bug (cloudflare/workerd#7051, still OPEN) by installing a global Cloudflare fetch transport adapter that re-decodes stacked `Content-Encoding` with Node codecs and forces `encodeResponseBody: "manual"`. Our `fetch-cache.ts` has no decode logic and `reference-pr/issues.md` #2983 is `not-applicable` (maintainer traced it to workerd). Next.js behavior comes from Node/undici's native decode, nothing vinext-specific. Conflicts in `fetch-cache.ts` and `server-globals.ts`.

### #2803: fix(cache): preserve ISR with request-time middleware (@james-elicx, draft)

- Decision: `superseded`.
- Why: our branch replaced the cache adapter design the PR hardens. Cloudflare uses a response-stage gateway: `packages/cloudflare/src/cache/cdn-adapter.worker.ts:869` ("Uncached gateway: request routing and middleware always execute here"), with the cached entrypoint behind it, plus `server/cacheability-request.ts` (middleware headers win over cache policy, ~:614-629) and tests `tests/response-stage-cacheability.test.ts`, `tests/cloudflare-cdn-worker.test.ts`. The PR's new files (`shims/cache-adapter-registration.ts`, `middleware-response-headers.ts` changes, origin-managed ISR switches) target the old single-adapter model, which no longer exists here. 61 files, would not apply.

### #2806: fix(shims): parse Pages data build IDs (@Boyeep)

- Decision: `superseded`.
- Why: `shims/server.ts:586-601` (`_parseBuildId`: build ID and page segment from a raw `/_next/data/<id>/....json` pathname, undefined otherwise), `:882-883` (`buildId` getter), `:622-625` (locale from the data segment); added by 7de555e3f / f1cfaa090 (#4103). `server/middleware-runtime.ts:~496-530` already handles `skipProxyUrlNormalize` raw data URLs (current vs stale build ID matching).

### #2823: fix(dev): refresh Pages hydration after render errors (@james-elicx, draft)

- Decision: `not-taken`.
- Why: draft, 1387 lines, replaces Vite's html-proxy with content-addressed modules and an HTML transform lock. Our tree already invalidates the stale proxy: `index.ts:~7757-7772` (`invalidatePagesHydrationProxies`, drops `?html-proxy&index=` modules in the client graph) and `server/dev-server.ts:~291-296` (`toHtmlTransformPath`, bare path for `transformIndexHtml`). The PR's remaining target is the overlapping same-URL success/error race, which is a corner case with a heavy fix. Revisit only if that race reproduces on our branch.

### #2839: fix(app-router): respect scroll padding top as viewport boundary during navigation (@NriotHrreion)

- Decision: `superseded`.
- Why: `shims/app-router-scroll.tsx:35-61` already has `getScrollPaddingTopPx` (same code as Next's `layout-router.tsx:72-83`) used as the viewport boundary; landed with 1490b2690 ("adopt Next.js's scroll and focus handler"). Our version also goes beyond the PR (`:106-110`).

### #2849: fix(cache): persist prerender resume data (@james-elicx, draft)

- Decision: `superseded`.
- Why: the later stacked version of this work is in: e1e5d6060 (merge of #4255, #4404, #4405, #4406...) and 30497d681 "resume Cache Components fallback shells from their build-time cache values" (`shims/resume-data-cache.ts`, `build/prerender.ts:~2425-2500` stores the private RDC artifact; `server/seed-cache.ts`), d35a9c510 / 0816c8f43 (what stays out of the RDC), 66b96717a (`unstable_cache` through the RDC). Cloudflare KV population: 3bd41534f. The PR's `server/prerender-data-cache.ts` has no counterpart because the RDC artifact design replaced it.

### #2850: fix(app-router): support runtime instant prefetch shells (@james-elicx, draft)

- Decision: `superseded`.
- Why: 47230ea1d "runtime prefetches for unstable_instant routes" (#4357, same author, merged via e1e5d6060): `server/app-page-static-shell-prefetch.ts:~54-60`, `shims/internal/app-route-prefetch-policy.ts:256-258` (runtime instant), `:365-392` (`hasAppRouteInstantConfig`: a full prefetch of a page with an `unstable_instant` config is ignored, like Next's `SubtreeHasInstant`). `feat(app-router): support the prefetch segment config as Next.js 16.4 ships it` (e19bb407b) is on top. Next 16.4.6 `prefetch-true-instant.test.ts` is mostly gated.

### #2853: fix(cache): resume cached fallback shells (@james-elicx)

- Decision: `superseded`.
- Why: same family as #2849: #4255 / #4404 / #4405 / #4406 (e1e5d6060) and e23a03490 ("don't resume a shell holding a placeholder-param cache", Next `fallback-shells` test), `server/app-ppr-fallback-shell*.ts`, `shims/ppr-fallback-shell.ts`, `shims/resume-data-cache.ts`. The PR is explicitly stacked on #2849 and adds a postponed-state marker and a `prerender-data-cache` runtime handler that our design does not use. The 4 skipped cases in 16.4.6's fallback-shells test are the "layout with unused params" ones.

### #2854: fix(build): preserve OpenTelemetry package boundaries (@james-elicx)

- Decision: `superseded`.
- Why: c0662be52 "fix(build): preserve OpenTelemetry package boundaries (#3281)", same author and title, same files: `config/server-external-packages.ts` (IITM/RITM at :44/:73, comment at :90, `@opentelemetry/` direct deps at :121), `index.ts`, `tests/otel-instrumentation-build.test.ts` (exists on our branch), `tests/server-external-packages.test.ts`.

### #2858: fix(app-router): reuse visited responses for full prefetch (@james-elicx)

- Decision: `superseded`.
- Why: eb7548076 "fulfill a full prefetch from a recent navigation's visited response (#4298)", same Next target (`force-stale/force-stale.test.ts`), same files (`app-visited-response-cache.ts`, `navigation.ts`, `link.tsx`, `app-browser-entry.ts`); `server/app-visited-response-cache.ts:21-36` ("BFCache that a full prefetch reads", `reuseAfterHistoryRestore`, `MAX_TRAVERSAL_CACHE_TTL`); 2571ce05d (#4356) covers prefetch reuse of a kept navigation.

### #2860: fix(cache): match segment cache staleness semantics (@james-elicx, draft)

- Decision: `superseded`.
- Why: global and per-page dynamic stale time are implemented: `server/app-page-response.ts:89,136-142` (`dynamicStaleTimeSeconds` header), `server/rsc-completion-metadata.ts`, `shims/internal/app-route-prefetch-policy.ts`; commits ba1e05237 (#4343), c92798c1c (#4300), 2571ce05d (#4356), 73f56ef3f (#2708), eb7548076 (#4298). Short-lived caches kept out of shells: 2e0139a89. In Next 16.4.6 `segment-cache-per-page-dynamic-stale-time.test.ts` is `describe.skip`, leaving only `segment-cache-stale-time.test.ts` (4 cases). Residual (BFCache traversal reuse after dynamic expiry, parallel-slot identity) is partly there (`MAX_TRAVERSAL_CACHE_TTL`) but not verified.

### #2862: fix(app-router): share prefetched layouts across routes (@james-elicx, draft)

- Decision: `not-taken`.
- Why: it targets `prefetch-layout-sharing.test.ts`, but in Next 16.4.6 the whole suite is `describe.skip(...)` with "TODO: Skipped due to flakiness" (`test/e2e/app-dir/segment-cache/prefetch-layout-sharing/prefetch-layout-sharing.test.ts:5`); the PR cites v16.2.6 where 5 cases ran. 55 files, depends on #2850's instant-shell module (superseded here), and adds new header protocol (`VINEXT_RETAINED_PREFETCH_LAYOUTS_HEADER`) with no test target left.

### #2867: fix(create-vinext-app): pnpm output loses ansi colors when installing dependencies (@NriotHrreion)

- Decision: `superseded`.
- Why: `init.ts:72-82` `getInstallCommandEnv` sets `FORCE_COLOR=1` when stdout is a TTY and the exec at `init.ts:865-885` still pipes and tees output but passes `env: getInstallCommandEnv()`, so pnpm output stays colored. Detection of ignored builds already uses `pnpm ignored-builds` (`init.ts:112-118`, used at `:1163`). Remaining difference: PR switches to `stdio: inherit`, which would also keep pnpm's interactive/progress rendering; ours still pipes. Cosmetic. Applies cleanly? No (`init.ts:35` hunk), would also need `tests/init-command-exec.test.ts` updates.

### #3001: next/web-vitals is implemented, not a no-op stub

- Decision: `integrated`.
- Commit: 0a0489ffd (author kept).
- Why: docs only. The README table had moved, so the row was re-applied by hand with the same text.

### #3014: cover metadata-like route filenames in the Pages Router

- Decision: `tests-only`.
- Commit: b45594dd7 (author kept).
- Why: #2923 is already fixed on the branch; the PR's build-level `it.each` over sitemap/robots/manifest/icon/opengraph-image/twitter-image Pages routes applied cleanly and passes.

### #3517: test(dev): reproduce excluded optional peer dependency failures (@james-elicx)

- Decision: `not-taken`.
- Why: Draft, tests-only fixture (optional-canvas). Its own body says the canvas test is expected to FAIL on the pinned Vite until vitejs/vite#23600 lands; no vinext fix is included. Our branch has no optional-canvas fixture and no fix, so adding it would add a red test. Revisit when Vite ships the fix.

### #3622: fix(app-router): queue router.refresh() behind an in-flight navigation (@james-elicx)

- Decision: `superseded`.
- Why: we already have it: server/app-browser-refresh-queue.ts (`queueRefresh`, line 45/91), wired at app-browser-entry.ts:3644, `runtime.queueRefresh?.(refresh)` in shims/app-router-navigation.ts:2854, type in client/navigation-runtime.ts:113, and tests/app-browser-refresh-queue.test.ts + tests/e2e/app-router/refresh-during-navigation.spec.ts.

### #3651: perf(app-router): yield a frame before committing a prefetched navigation (@james-elicx)

- Decision: `not-taken`.
- Why: Draft. Reverses the deliberate "commit in the click task" behavior (#2318) and its tests; changes timing/history semantics (superseded navs write no history entry, `useLinkStatus` pending can paint). No `app-browser-paint-yield` on our branch. INP-only optimization, not a Next.js behavior bug; high regression risk against our 800 parity commits.

### #3655: fix(fonts): generate the adjusted fallback face for next/font/local (@james-elicx)

- Decision: `superseded`.
- Why: commit 4b08369c9 "fix(fonts): generate the adjusted fallback face for next/font/local" is on our branch; build/local-fonts/font-file.ts (340 lines) and fallback-metrics.ts exist, `resolveLocalFontFallbackSource`/`buildFallbackFontFace` used in plugins/fonts.ts:1366, `hotUpdate` at fonts.ts:1262, shim uses `adjustedFallbackCSS` (shims/font-local.ts:302), tests/local-font-fallback-metrics.test.ts present.

### #3658: perf(client): keep image-config behind the next/image route boundary (@james-elicx)

- Decision: `superseded`.
- Why: build/client-build-config.ts already lists `"image-config"` in ROUTE_OWNED_CLIENT_SHIMS (line 23, with the ipaddr.js comment) and in PAGE_OWNED_CLIENT_SHIMS (line 46). Optional: its production-build test (keeps remote-pattern helpers out of the eager bootstrap) could be added as coverage.

### #3661: chore(perf): add a large Pages Router dev cold start scenario (@jantimon)

- Decision: `not-taken`.
- Why: Upstream benchmark/CI infra only (.github/workflows/perf.yml, benchmarks/perf/*); not relevant to our fork's parity work.

### #3682: fix(app-router): plain-text 404 for subresource requests to unmatched paths (@AhmedElBanna80)

- Decision: `superseded`.
- Why: server/non-html-sec-fetch-dest.ts ("Ported from Next.js: is-non-html-sec-fetch-dest.ts") is wired in app-rsc-handler.ts:248 and :3376 (`isNonHtmlSecFetchDest(request.headers.get("sec-fetch-dest"))`).

### #3686: fix(image): fix custom-loader srcSet, support images.loaderFile (@AhmedElBanna80)

- Decision: `superseded`.
- Why: commit 4b4c051d9 "Squashed from cloudflare/vinext#3686" is on our branch (image-loader-file.ts, image-props.ts, image.tsx, next-config.ts `loaderFile`, tests/image-loader-file.test.ts, image-component.test.ts). Only the static-export e2e fixture was deliberately left out (needs ipaddr.js fixture dep).

### #3689: fix: answer a fetch action's redirect with 200, not 303 (@AhmedElBanna80)

- Decision: `superseded`.
- Why: `shouldUseForwardedActionRedirectStatus` no longer exists in packages/vinext/src; app-server-action-execution.ts:1768-1775 returns 200 for fetch-action redirects with a comment citing Next.js action-handler.ts (only the MPA form path keeps 303 at line 1453). Note: this is currently an UNCOMMITTED change in the working tree (git diff shows the file modified), so commit it with its test updates (action-runtime-security, app-action-forwarding, app-router-production-server, app-server-action-execution tests are also in the dirty list).

### #3730: fix(web): revalidate benchmark pages with stale-while-revalidate tags (@james-elicx)

- Decision: `not-taken`.
- Why: Draft, touches upstream's apps/web benchmark dashboard only (apps/web/app/lib/benchmarks/server.ts); not part of our fork's packages.

### #3739: fix(image): keep PNG and GIF sources when the client accepts neither AVIF nor WebP (@Adnan-Husayn)

- Decision: `superseded`.
- Why: server/image-optimization.ts:652-663 `negotiateImageFormat(accept, formats, sourceMediaType)` returns the source media type (except webp/avif -> jpeg) and handleImageOptimization passes `sourceMediaType` (line 1265-1269). Matches Next.js imageOptimizer behavior.

### #4359: feat(app-router): reuse prefetched static shells across params they don't read (varyParams) (@james-elicx)

- Decision: `superseded`.
- Why: merged on our branch by e1e5d6060 "Merge the Cache Components / PPR stack (cloudflare/vinext)", whose message lists #4359. `X-Vinext-Vary-Params` is in packages/vinext/src/server/app-rsc-render-mode.ts and tests/prefetch-cache.test.ts; `seedStaticShellPrefetchFromVaryingShell` is in app-browser-entry.ts, shims/app-router-navigation.ts and shims/link.tsx.

### #4363: fix(navigation): reuse a varying static shell for a navigation without a prefetch (@james-elicx)

- Decision: `superseded`.
- Why: listed in the same merge e1e5d6060. Navigation seeding via `seedStaticShellPrefetchFromVaryingShell` is present in packages/vinext/src/server/app-browser-entry.ts.

### #4378: ci: render PR previews with TanStack Redact (@james-elicx)

- Decision: `not-taken`.
- Why: draft experiment that only touches the upstream repo's CI (deploy-examples.yml, a Redact patch and lockfile). Nothing for the fork's runtime.

### #4379: ci: run Workers with the TypeScript Web Streams implementation (@james-elicx)

- Decision: `not-taken`.
- Why: draft "not for merge" experiment. It sets the experimental `typescript_implemented_streams` flag on 36 wrangler configs, bumps the toolchain, and found production RPC streams broken. Nothing in packages/ needs it.

### #4404: feat: resume Cache Components fallback shells from a stored prelude (@james-elicx)

- Decision: `superseded`.
- Why: listed in the merge e1e5d6060. `pprShellResume` is present in server/app-page-dispatch.ts, app-page-render.ts, app-page-stream.ts and app-ssr-entry.ts.

### #4405: feat: resume a Cache Components path from its own shell (@james-elicx)

- Decision: `superseded`.
- Why: listed in the merge e1e5d6060 (same PPR stack).

### #4406: feat: decide Cache Components shell requests from stored generated params (@james-elicx)

- Decision: `superseded`.
- Why: listed in the merge e1e5d6060 (same PPR stack).

### #4407: fix: leave uncached fetches and private caches to Cache Components shell holes (@james-elicx)

- Decision: `superseded`.
- Why: listed in the merge e1e5d6060 (same PPR stack).

### #4408: fix: leave search params to Cache Components shell holes (@james-elicx)

- Decision: `superseded`.
- Why: listed in the merge e1e5d6060 (same PPR stack).

### #3752: docs(cloudflare): document deployment with Cloudflare Workers Builds (@reginaldalfret)

- Decision: `superseded`.
- Why: docs/deploying/cloudflare.mdx:151 "### Deploy with Workers Builds" has the settings, and README.md:361 links to it. The PR only edits packages/cloudflare/README.md, and its advice (`pnpm exec vinext-cloudflare deploy --skip-build`) is covered more completely in our docs (it also notes `cloudflare.config.ts` vs Wrangler config and the Response Store sequencing at docs/getting-started/migrating-from-opennext.mdx:377).

### #3763: fix(build): inline CSS manifest for Nitro builds (@AhmedElBanna80)

- Decision: `superseded`.
- Why: `vinext:inline-css-manifest` in packages/vinext/src/index.ts:10557-10590 already reads the client dir from the client env's `build.outDir` and the RSC dir from `this.environment.getTopLevelConfig().environments.rsc?.build.outDir` with a comment about Nitro writing the RSC service elsewhere. That is exactly the PR's change. tests/inline-css-build.test.ts has no Nitro case (`grep -i nitro` empty), so the PR's Nitro test (build fixture with nitro(), run `.output/server/index.mjs`, expect inline `<style>`, no `<link rel=stylesheet>`) would add coverage.
- Since eb38c7c7c the Nitro case is tested: `tests/app-router-nitro-build.test.ts` "inlines App Router stylesheets" (#3762).

### #3768: feat(app-router): adopt the Next.js 16.3 scroll and focus handler (@AhmedElBanna80)

- Decision: `superseded`.
- Why: commit 1490b2690 "feat(app-router): adopt Next.js's scroll and focus handler (builds on #3768)" brought this PR in unchanged (Co-authored-by the author) and closes #2810/#2831; reference-pr/issues.md:69,73 record it. tests/e2e/app-router/nextjs-compat/parallel-routes-scroll-owner.spec.ts already exists. A later 088c62ef3 refines it ("don't scroll a page a soft navigation keeps").

### #3841: fix(config): make the slash before a trailing :path* optional after other params (@james-elicx)

- Decision: `superseded`.
- Why: our config sources compile with a path-to-regexp port (config/config-source.ts:36-80 uses `parsePathPattern` and `pathTokensToRegExpSource` from utils/path-to-regexp.ts, case-insensitive plus optional trailing slash), not the old hand-rolled regex branch the PR patches. path-to-regexp makes the prefix of a trailing `/:param*` optional, as in Next.js. The PR's `config-matchers.ts` hunk no longer applies. Could still copy its test cases (`/:locale/files/:path*` matching `/en/files`, unnamed groups, `+` staying required) as a coverage check: tests-only if wanted, low value.

### #3889: fix(image): resolve Pages Router image sources through middleware (@james-elicx)

- Decision: `superseded`.
- Why: the branch already routes the Pages image source through `runPagesRequest` as a header-less GET so middleware sees it: `server/pages-request-stage-entry.ts` `resolvePublicImageSource` (~lines 838-925, "like Next.js' fetchInternalImage"), `prod-server.ts` (~2358, ~3407), `server/image-optimization.ts:985-1019` (`imageSourceErrorResponse`, `imageSourceStatusResponse`), commit b8ec36568 "keep the status a local image source was answered with". Test fixtures with `image-middleware`/`open-image` already in `tests/fixtures/pages-basic/{middleware.ts,next.config.mjs}`, `tests/worker-image-optimization.test.ts`.

### #3894: fix(actions): bind inline Server Action captures to their action id (@james-elicx)

- Decision: `superseded`.
- Why: installed `@vitejs/plugin-rsc` 0.5.38 (workspace catalog `^0.5.38` at HEAD `pnpm-workspace.yaml:60`) already passes the action id to the encryption runtime: `dist/plugin-DJhdAGBA.js:1699-1700` emits `encryptActionBoundArgs(value, "<referenceKey>#<name>")` / `decryptActionBoundArgs(value, id)`, and `dist/utils/encryption-runtime.js` uses the id as AES-GCM additional data. That is the same binding Next does (`encryption.ts:48-69`, `failed to decrypt`). So vinext's custom `vinext:inline-server-actions` hoist plugin is unnecessary.

### #3913: fix(app-router): load only the rendered page's client references during SSR (@jgeurts)

- Decision: `superseded`.
- Why: the branch has a different, route-planned solution for the same cold-start cost: 91e2c0619 "preload only the rendered route's client references during SSR (#4114)", 359b4fba5 (#3697, group client references by route), 610fd5be5 (#4193), `server/app-client-reference-preloader.ts` (`RouteClientReferences`, per-route sets) and `plugins/rsc-client-reference-loaders.ts`. The PR's Flight-stream-driven preload would conflict deeply with that design (8 conflicting files).

### #3914: chore(perf): add a production server cold start scenario (@jgeurts)

- Decision: `not-taken`.
- Why: CI benchmark scenario for the upstream repo's perf publisher (`benchmarks/perf/scenarios.json`, README, adapter). Motivation is #3913's cost, already addressed on our branch by #4114. It applies cleanly, so it is harmless to take later, but it adds nothing to Next.js parity.

### #4091: feat(dev): follow re-exports through side-effect-free modules in the RSC environment (@james-elicx, draft)

- Decision: `not-taken`.
- Why: draft "for discussion" for issue #4007 (`@heroui/react` barrel, createContext in RSC dev). The concrete issue is already fixed on the branch by 3aad320fb "support @heroui/react in Server Components (#4099)" (default `optimizePackageImports` for the barrel) plus `plugins/optimize-imports.ts`; the branch also has `createSideEffectsDeclarationCheck` for the client reference graph. The PR adds a new dev-only transform for every RSC module (about 0.5-0.7 ms hook time per module, `pnpm-lock.yaml` and fixture package changes conflict). Dev-only Turbopack-style tree-shaking for arbitrary `sideEffects: false` barrels is not a Next.js behavior we can verify; revisit only if a second package shows the same failure.

### #4132: fix(app-router): keep shared layouts out of ancestor loading entries (@umeraamir69)

- Decision: `superseded`.
- Why: the code the PR edits no longer exists. `app-page-route-wiring.tsx` at HEAD wraps a layout in the ancestor `loading.tsx` Suspense only when `isOutermostEntryBelowLoading(...)` (lines ~1760-1776; 11771c491 / #4220 "render an ancestor loading boundary once below nested layouts"), keyed by the loading segment's stable reset key. The remount scenario (#1523) is recorded as `fixed-upstream` in `reference-pr/issues.md:146` (c296ad34d, #2940), and `tests/e2e/cloudflare-workers/layout-identity.spec.ts` is already on the branch. The patch conflicts in `app-page-route-wiring.tsx` and its test. Not verified in a browser whether an `isPrefetchLoadingShell`-only wrap would change the remount case; the PR notes its own e2e and manual checks were unchecked.

### #4222, fixes #4219: Cap bot User-Agent matching at 1 KiB (@app/ask-bonk)

- Decision: `adapted`.
- Commit: c2e10bc0e.
- What it does: a User-Agent over 1024 characters skips bot detection (`MAX_USER_AGENT_LENGTH`, `utils/html-limited-bots.ts:34`), and the Google bot pattern is Next.js's. Earlier triage left it out as post-16.4.6 (Next 7499b034); the decision was reversed to close #4219.

### #4255: feat(app-router): resume Cache Components fallback shells from their build-time cache values (@james-elicx)

- Decision: `superseded`.
- Why: merged into our branch by e1e5d6060 ("Merge the Cache Components / PPR stack ... #4255 ... #4357", 2026-11-09). All 38 non-fixture files exist in HEAD (e.g. `shims/resume-data-cache.ts`, `static-assets-adapter.build.ts:48` `postponedPath`). One later PR commit (5d9efeee8, test-only cleanup of a removed flag, 2026-11-23) is not in our branch; our branch removed/reworked the flag on its own.

### #4261: feat(app-router): produce Cache Components fallback shells at runtime (@james-elicx)

- Decision: `superseded`.
- Why: merged by e1e5d6060 (2026-11-09). The PR head has later commits not in our branch: 9637bae0f (run a shell's generateStaticParams in the routing check's work store), f05edff7e (keep a fallback shell's cacheLife expire, stop seeding unread RSC part), 7f1bfc6ce (serve shells for partially generated params, store a shell's special error); files `app-page-dispatch.ts`, `app-page-request.ts`, `app-ppr-fallback-shell-production.ts`, `seed-cache.ts`. Our branch has since reworked the same files itself (be54036bb, e23a03490, f64d88277, ec6a8a67c, 99cf7c884). Worth a diff of those three commits' tests against HEAD; not blocking.

### #4263: feat(app-router): fill a generated path's missing fallback shells when it renders for the cache (@james-elicx)

- Decision: `superseded`.
- Why: merged by e1e5d6060; our commit dfe5853dd carries the feature. Later PR commits not in our branch: 61accb9e4 (render the path when scheduling shells throws), b1777aa71 (regenerate a stale shell found while filling), b83fa1a01 (RSC requests also get fallback shells, `app-rsc-handler.ts`, `app-rsc-response-stage.ts`). Small robustness fixes; candidates to port with their tests in `tests/app-page-dispatch.test.ts` / `tests/app-rsc-handler.test.ts`.

### #4294: test(app-router): prove cached values survive re-renders on a warmed deploy (@james-elicx)

- Decision: `superseded`.
- Why: merged by e1e5d6060. HEAD already has `tests/e2e/cloudflare-workers/resume-data-cache.spec.ts` and `examples/app-router-playground/app/e2e/resume-data-cache/{page.tsx,server-action/*}`.

### #4355: feat(app-router): prefetch Cache Components pages' static shells (@james-elicx)

- Decision: `superseded`.
- Why: merged by e1e5d6060; HEAD has `app-page-static-shell-prefetch.ts` and all 26 PR files. Later PR commits not in our branch: 6d4c31722 (middleware must not override `X-Vinext-Static-Shell`, stored shell never replays cache-state headers, redirect resets kept shell metadata), 96cb6b0bf (stream a redirect target's metadata in its own boundary), 766ddce9c (keep a static shell's cacheLife expire with indefinite lifetime). Touch `app-browser-entry.ts`, `app-optimistic-routing.ts`, `app-page-static-shell-prefetch.ts`; our branch has since changed these (f64d88277, 99cf7c884), so port with tests individually if wanted.

### #4357: feat(app-router): runtime prefetches for unstable_instant routes (@james-elicx)

- Decision: `superseded`.
- Why: merged by e1e5d6060 (listed in its message). Later PR commits not in our branch: 83b1d1aeb (start a runtime prefetch's `after()` work when its response closes) and 7c921e3ef (only track the response when it has after() work), both in `app-page-dispatch.ts` with tests in `tests/app-page-dispatch.test.ts`. Our `app-page-dispatch.ts` was reworked since (f64d88277 sends App Shell and runtime prefetches); check whether the after() timing is already handled before porting.

### #4548: fix(image): type image sources by their bytes, like Next.js (@james-elicx)

- Decision: `superseded`.
- Why: `d692a13c0` "fix(image): type image sources by their bytes, like Next.js" is a squash of all 16 PR commits (message says "Squashed from cloudflare/vinext#4548 (16 commits)"). The PR head still has exactly 16 commits and `image-source-reader.ts` is identical to HEAD's. `image-optimization.ts` on HEAD has `withDetectedImageContentType` and `sniffImageContentType`. The remaining diff is only our later image commits (remote images, redirects and others).

### #4566: fix(cjs): skip require() calls in branches a define makes dead like Next.js (@james-elicx)

- Decision: `superseded`.
- Why: `3c2ec2663` "drop require() calls in unreachable NEXT_RUNTIME branches (#4908)" is the maintainer's own fix for #3758. It adds the `vinext:next-runtime-fold` plugin (`index.ts:3427-3445`) that runs before vite-plugin-commonjs, plus `typeof-window.ts` folding. Tests are `tests/instrumentation-next-runtime.test.ts` and `tests/type-of-window.test.ts`. `reference-pr/issues.md` already marks #3758 `fixed`.

### #4581: fix(cloudflare): read the output cf writes to stderr when it uploads a version (@johnhenry)

- Decision: `superseded`.
- Why: `3b5ae30f4` "fix(cloudflare): read the log cf writes to stderr during version deploys (#4609)". HEAD `packages/cloudflare/src/version-deploy.ts:262-300` has a `spawnSync` executor that concatenates stdout and stderr and throws with both. `runCfVersionUpload`, `runCfVersionDeploy` and `runCfTriggersDeploy` use it (lines ~382, 405, 434). The tests in `tests/cloudflare-version-deploy.test.ts` already cover stderr. The PR's `execFileSync` wrapper is redundant (and its diff conflicts).

### #4620: fix(cloudflare): run getStaticPaths for conditional Workers Cache requests to Pages pages (@james-elicx)

- Decision: `superseded`.
- Why: both PR commits are on the branch. `af733d26b` is a cherry-pick of `96c654b68`, which is the PR's first commit, and `85dd29672` is the PR's second commit `6c3e6df6b` ("keep app validators on cacheable non-200 Pages responses"). HEAD `cdn-adapter.worker.ts` no longer sets `regeneratesStoredEntry` from conditional headers (only the response-store adapter sets it, line 286).

### #4628: fix(standalone): trace runtime imports so undeclared peer dependencies ship (@james-elicx)

- Decision: `superseded`.
- Why: `bd0649c0d` "fix(standalone): trace runtime imports so undeclared peer dependencies ship" plus `480b2af8a`, `2b73fb8e3` and others bring in the tracer. `reference-pr/issues.md` marks #3486 `fixed`. The PR head (`9df8e5e40`) has two later commits that HEAD lacks (diffing the PR's `build/standalone.ts` against HEAD's): `export {} from "x"` empty re-exports (`EMPTY_EXPORT_PRESCAN`) and trailing-slash or `.`/`..` specifiers resolving as directories only (`resolveDirectoryCandidate`). It also stops exporting `TRIVIA_PATTERN` from `ast-utils.ts` (cosmetic).

### #4635: fix(image): preserve animated AVIFs (@Mohamedajab)

- Decision: `not-taken`.
- Why: Not Next.js behavior. Next.js 16.4.6 `image-optimizer/transform.ts:25` has `ANIMATABLE_TYPES = [WEBP, PNG, GIF]`, so it still optimizes an animated AVIF. Our HEAD `image-animation.ts` header comment says exactly this ("Next.js still optimizes an animated AVIF"). The PR cites vercel/next.js#101173 (the `is-animated` v3 AVIF detection), but Next only calls `isAnimated` for those three types. Taking it would deviate from the parity target.

### #4638: fix(pages-router): match a page's client sourcemap to its browser build (@james-elicx)

- Decision: `not-taken`.
- Why: not on the branch (no `page-source-content` plugin). But it is not Next.js parity. Next's webpack path runs `next-ssg-transform` inside SWC with `inlineSourcesContent: this.sourceMap` (`next-swc-loader.ts:184`), so the original page source (including `getServerSideProps`) is what lands in `sourcesContent`. The PR itself only claims the map "shows the page as the browser build compiles it". It adds a new post-ordered load plugin, oxc recompiles per page and a lot of sourcemap line-accounting for a client-sourcemap-only edge. If wanted as a security hardening, `git apply --3way` is clean on `index.ts`, `strip-server-exports.ts` and `tests/build-optimization.test.ts`; it brings an e2e spec and 5 fixture pages.

### #4676: fix(image): detect rendered aspect-ratio distortion in next/image (@vshalpnjabi)

- Decision: `not-taken`.
- Why: ports Next.js canary #101349 (post 16.4.6). Next.js 16.4.6 client/image-component.tsx:146-156 has the older "has either width or height modified, but not the other" check instead, so the PR's algorithm is not the 16.4.6 reference. Note our shims/image.tsx has no dev sizing warning at all (git grep "width or height modified" empty); if wanted, port 16.4.6's check separately. Dev-only diagnostic; PR also edits playwright.config.ts and the app-basic fixture next.config.
- Rule applied to canary ports: a canary bug fix to 16.4.6 behaviour is taken, a canary feature is not. This PR adds a new warning that exists only in canary, so it is not taken; #4712 fixes a wrong result of a warning 16.4.6 already has, so it is.

### #4696: fix(shims): stabilize metadata keys and prevent smooth scroll on route transitions (@rsoaresdev)

- Decision: `not-taken`.
- Why: (1) removing the `intent.targetHoistedInHead` early return in applyAppRouterScrollFallback deliberately undoes a behavior kept to mirror Next's legacy scroll handler (the removed comment says it must not be masked); (2) the metadata change only rewrites keys in ViewportHead (title claims MetadataHead), where sequential keys are already stable across identical renders, so the "remount" rationale is not demonstrated; (3) smooth scroll is already handled: disableSmoothScrollDuringRouteTransition is used in app-router-navigation.ts:2398/2405, app-router-scroll.tsx and router.ts (e16a56a57 #3958). Only the `retryScrollTo` wrap is new and unmotivated. No tests. Mixed concerns.

### #4697: fix(build): leave Vite build metadata out of static export output (@james-elicx)

- Decision: `superseded`.
- Why: commit 45d16c324 ("fix(build): leave Vite build metadata out of static export output", 2026-11-13); build/lifecycle.ts:362-370 now removes `.vite/` from the export, with follow-ups 663527ed1 and 0b2fc6289 (public/.vite files, custom distDir). tests/e2e/static-export/app-router.spec.ts:259 covers manifest.json and ssr-manifest.json.

### #4713: fix(pages): serve prerendered Pages routes from build output on the Node server (@alcora-dev)

- Decision: `superseded`.
- Why: our commit 9b57e4672 "fix(prod-server): serve prerendered Pages Router routes from the seeded cache" fixes the same issue (#4389). It added `server/prerendered-pages-entries.ts` (`collectPrerenderedPagesEntries`, also used by `static-assets-adapter.build.ts`), and `seedMemoryCacheFromPrerender` (`server/seed-cache.ts` ~line 262-285) seeds PAGES/REDIRECT/null entries at startup; Pages-only server seeds too.

### #4726: perf(pages-router): load Next.js-like client chunks (@james-elicx)

- Decision: `not-taken`.
- Why: perf/chunking-only (fewer client JS files), not a Next.js behavior bug. 100 files, +25k lines, GitHub reports `mergeable: CONFLICTING`; touches `index.ts`, `client-build-config.ts`, `pages-client-entry.ts`, `shims/router.ts` (all heavily changed on our ~800-commit branch), requires Rolldown 1.2.18+ `experimentalInlineCommonChunks`, and changes client stylesheet navigation. Nothing on our branch (`pages-app` chunk / `pages-client-chunks`) overlaps. Risk >> value for parity goal; revisit only after upstream merges and stabilizes.

### #4729, fixes #4728: fix(app-router): keep a pending navigation when a same-URL server action revalidates (@alcora-dev, DRAFT)

- Decision: `not-taken`.
- Fixed instead by: fc7322418, which took the PR's ideas.
- Why: still a draft with large queueing machinery (`waitForUserNavigationDispatch`, `getUncommittedUserNavigationState`, `retireSupersededActionRedirectRenders`) on a navigation controller our commits reworked. fc7322418 applies a same-URL action tree that arrives after its navigation dispatched but before it committed only after that commit, and queues actions behind navigations (#2897).

### #4747: fix(cache): keep App pages with an encoded percent sign on the shared cache path (@ash1day)

- Decision: `superseded`.
- Why: commit 670fa0216 "fix(app-router): match percent-containing params without decoding them twice"; `server/app-rsc-handler.ts` ~line 351-360 has `escapeDecodedPathnamePercents` using `/%(?!2f|23|3f|5c)/gi` with the same doc comment citing vercel/next.js#99121. (Minor: our regex does not special-case `%25252F` via the `(?:25)?` form the PR uses; the PR's tests for `%25252F`/`%252523` bypass could be run against our version as a check.)

### #4762: chore(deps): bump next from 16.2.7 to 16.4.5 (@dependabot)

- Decision: `not-taken`.
- Why: only changes `tests/fixtures/init-react-upgrade/package.json` (`next` pin 16.1.6 -> 16.4.5), which is a deliberately old fixture for `tests/init-react-upgrade.test.ts`; our repo catalog is `next: 16.2.7` (`pnpm-workspace.yaml:85`). Bumping a fixture pin gains nothing; our parity target is 16.4.6 anyway.

### #4763: build(deps): bump next from 16.2.7 to 16.4.5 in /benchmarks/nextjs (@dependabot)

- Decision: `not-taken`.
- Why: benchmark-only (`benchmarks/nextjs/package.json`, currently `next: 16.2.7`), no runtime/parity effect, and 16.4.5 is already behind our 16.4.6 reference. Take a bump ourselves only if benchmarks matter.

### #4780: build(deps-dev): bump eslint-config-next from 16.3.5 to 16.4.6 (@dependabot)

- Decision: `not-taken`.
- Why: lockfile-only diff; the repo has no eslint-config-next dependency in tracked package.json files (only in a test fixture), and the lock hunks shown would also move `nitro-nightly` from 3.0.1-20260512 to 4.0.0-20251010 (a downgrade). Our lockfile still has nitro-nightly 3.0.1-20260512-093145-0498ce70.

### #4781: chore(deps): bump next from 16.2.7 to 16.5.0 (@dependabot)

- Decision: `not-taken`.
- Why: same fixture-only change as #4762 (`tests/fixtures/init-react-upgrade/package.json`, 16.1.6 -> 16.5.0); 16.5.0 is beyond our 16.4.6 parity target and the pin is intentionally old.

### #4825: fix(app-router): resolve cached actions during static parameter generation (@zitihc)

- Decision: `superseded`.
- Why: commit a1e7ffed5 "keep Server Actions returned from a cached function callable". `cache-runtime.ts:~414-418` already loads each Server Action's real module in the decoded result, with the `preserveServerReferences` context option (L262). `tests/app-router-production-build.test.ts` already references the Next test `use-cache-generate-static-params-server-action`.

### #4835: perf(cloudflare): read a static shell through the gateway's read of its prefetch (@james-elicx)

- Decision: `not-taken`.
- Why: performance-only change to the Cloudflare Response Store (2 reads down to 1). It is stacked on upstream #4685 ("own shell", still OPEN upstream and absent from our branch: no `ownShell`, `appPageShellPart` or page-shell header in `packages/cloudflare`). It does not change Next.js-observable behavior. Revisit only if we adopt #4685.

### #4905: fix(image): honor images.loaderFile and build custom loader srcSets like Next.js (@james-elicx)

- Decision: `superseded`.
- Why: commit 4b4c051d9 "honor trailingSlash, fix custom-loader srcSet, support images.loaderFile". HEAD has `shims/image-loader-file.ts`, the alias in `index.ts:4666` and `resolveImageLoaderFile` (L1931-1946) with the same errors ("cannot be used with images.loaderFile", "does not exist at"), the `missing "loader" prop` and `missing default export` errors in `image-props.ts:575,592`, and legacy layout srcSet handling (`image-props.ts:492-498`), plus `tests/image-loader-file.test.ts`. All 7 touched source files conflict.

### #4917: fix(app-router): keep interception config off route handlers (@RealBhupesh)

- Decision: `superseded`.
- Why: commit 9adf46796 "take an intercepted render's force-dynamic from its own config tree". HEAD `app-rsc-entry.ts:~439` computes `forceDynamic: directRequestForcesDynamic(route, forcesDynamic)` only. Intercept trees are separate (`interceptForcesDynamic`, L469/498). A route handler's own export decides, and interceptor config no longer leaks into it. The PR's `(!route.routePath && ...)` patch targets the old shape, which no longer exists.

### #4921: fix(export): preserve custom Next.js distDir output (@RealBhupesh)

- Decision: `superseded`.
- Why: commit 1a1685b59 "write the static export to a custom distDir like Next.js", with 68c50a49b, 0b2fc6289 and 0bd2dcec9 for the safety checks and reserved directories. `run-prerender.ts:163-208` `copyStaticExportToDistDir` copies the finished export to `distDir`, matching Next's `hasCustomExportOutput`. `config.distDir` is kept by `next-config.ts:2659`. The PR instead redirects the client build output and threads it through the prerender pool, prod server and Cloudflare deploy; those hunks conflict (`deploy.ts`, `next-config.ts`, `build-outdir.test.ts`).

### #4933: feat(cloudflare): let the Worker entry export its own Workers Cache entrypoints (@luigiplr)

- Decision: `not-taken`.
- Why: opt-in Cloudflare adapter option (`workersCacheCdnAdapter({ exportEntrypoints: false })`) with no Next.js equivalent, so it adds nothing to Next 16.4.6 parity. HEAD `workers-cache-cdn-adapter.ts:63` always appends the exports. It applies cleanly (3 files, tests included) if we ever want it, but it is out of parity scope.

### #4987: fix(cloudflare): refresh stale fetch and unstable_cache entries where read on Response Store (@james-elicx, draft)

- Decision: `not-taken`.
- Why: Draft "stacked on #4835", and it removes #4834's whole-render replay mode (`regeneratesDataEntry`, `capturedEntry`). Both #4834 and #4835 are still OPEN upstream, and `git grep regeneratesDataEntry|capturedEntry HEAD` is empty, so the code it deletes is not on our branch. Our `packages/cloudflare/src/cache/response-store-data.runtime.ts` (lines ~583-651) still has the older page-replay `revalidator`/`replayable` model, so the diff would not even apply. Revisit only if #4834/#4835 are taken first; the idea (FETCH entries refresh through the caller path, as in Next's patch-fetch) is sound.

### #5088: fix(app-router): show a raw history URL in a Transition so suspending components keep their content (@james-elicx, draft)

- Decision: `superseded`.
- Why: commit b84229de1 ("... shallow URL updates in a transition") fixes #3678: "history.pushState/replaceState updates reached usePathname and useSearchParams through useSyncExternalStore ... The App Router root now renders the new URL in a transition and publishes it to the shared store after commit (Next.js restore action)". `tests/fixtures/app-basic/app/shallow-test/suspends-on-search-params/page.tsx` already exists on HEAD and `tests/e2e/app-router/advanced.spec.ts` was extended in that commit. The PR's patch fails to apply (`navigation-runtime.ts`, `app-browser-entry.ts`, `app-router-navigation.ts` diverged).

### #5141: fix(build): keep per-build server values in one fixed-name module (@alcora-dev)

- Decision: `not-taken`.
- Why: vinext build-output reproducibility/Workers upload-caching feature (issue #5140), not Next.js parity. Our branch still inlines the values (`index.ts:9693-9696` serverDefines, `entries/app-rsc-entry.ts:650,1249` `__draftModeSecret`). It is a large mechanism (new renderChunk plugin, prod-server hash/refresh logic, entry generators, vite.config.ts, lockfile, 30+ files) against files we have rewritten (prod-server.ts +698 lines vs upstream, pages-server-entry.ts +143, app-rsc-entry.ts). Would need heavy re-adaptation and carries risk to our prod-server. Revisit only if chunk-hash stability on Workers becomes a goal.

### #5153: chore: version packages (@github-actions)

- Decision: `not-taken`.
- Why: upstream Changesets release PR (vinext 1.4.9, CHANGELOG + package.json). Our fork versions independently (packages/vinext/package.json is 1.4.8 and we do not publish from upstream's changesets). Its listed fixes #5148, #5098, #5096: #5096 is already in (`5f3eb71db`); the rest are upstream release notes.

### #5157: fix(server-actions): send deployment identity on Flight responses (@yunshu0909)

- Decision: `not-taken`.
- Why: contradicts our 16.4.6 target. `build/templates/app-page-runtime.ts` l.2032-2037 sets `x-nextjs-deployment-id` only when `isRSCRequest && !isPossibleServerAction && deploymentId` (comment: for actions it comes from the prefetched redirect target). The PR follows vercel/next.js#102634, newer than 16.4.6. Our branch already has page-Flight handling (`applyRscDeploymentIdHeader` in app-page-*.ts). It would also conflict with the #5136 rewrite of app-server-action-execution.ts. Revisit if we move parity to a newer Next.

### #5158: fix(dev): prevent browsers from storing page responses (@Erlan-Bam)

- Decision: `superseded`.
- Why: our commit `182a3b2ff` "fix(dev): send Cache-Control no-store on dev documents, RSC and data" (cites the same vercel/next.js#97505; touches app-page-response.ts, cache-control.ts, dev-server.ts, the same e2e specs and tests/pages-router.test.ts, features.test.ts) plus `5a90b67b8` (keep route cache policy for build-time prerenders). Not worth porting tests: ours cover the same four representations. Optional: confirm our no-store survives `next.config` headers on the App Router, the one point the PR's wording emphasizes.

### #807: fix: stable client reference id (@hyoban, draft)

- Decision: `tests-only`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- Why: Its code commit was reverted upstream; the stable-client-reference Playwright test and fixture came over.

### #1870, fixes #1506: fix(build): support Babel flowtype page compilation (#1506) (@james-elicx)

- Decision: `not-taken`.
- Fixed instead by: c0f645ee4.
- Why: Its Flow-only Babel path is covered by the general project Babel config support from #2360.

### #1943: fix(middleware): authenticate hybrid context bridge (@james-elicx, draft)

- Decision: `tests-only`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- Why: The security bug is fixed by bcb6cdab7 (sealed forwarded middleware context); the PR's tests came over.

### #2083, fixes #1985: fix(router): treat hash removal as a hash-only navigation (@Xplod13)

- Decision: `adapted`.
- Commit: b4933f094.
- What it does: Pages half: removing only the hash is a hash-only change. The App Router half was already in.

### #2085, fixes #1986: fix(app-router): settle in-flight navigation when the dev recovery boundary catches (@Xplod13)

- Decision: `adapted`.
- Commit: b84229de1.
- What it does: Navigation commits unmounted by the dev recovery boundary are settled.

### #2220: fix(pages): support styled-jsx in streaming SSR (@james-elicx)

- Decision: `adapted`.
- Commit: b4933f094.
- What it does: Runtime half: the Pages render wraps the tree in a styled-jsx StyleRegistry (fixes #1556).

### #2344: fix(scss): resolve tilde CSS imports (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Partial: Sass `@import '~pkg/x.css'` targets are rewritten so PostCSS resolves them (Next test `scss/npm-import-tilde`), composed with the branch's `additionalData` wrapper.
- Review fix (cc3d726e1): the tilde rewrite preprocesses the Sass source, because Sass emits `@import "~x.css"` as is and Vite's @import resolver ignores user plugins. The three scan loops are one shared tokenizer (`plugins/sass.ts`). Test: `tests/sass-options.test.ts`.

### #2348: fix(build): apply configured webpack loaders (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Partial: configured webpack loaders are applied, not only run for `process.env` side effects (Next test `webpack-loader-set-environment-variable`).
- Left out: Parts covered by #5065's `turbopack.rules` path were not duplicated.

### #2360: fix(build): honor project Babel configs (@james-elicx)

- Decision: `adapted`.
- Commit: c0f645ee4, 269a831ea.
- What it does: A project Babel config compiles project files, transpilePackages and external sources before vinext's JSX/oxc transforms (fixes #1506, Flow). Its rel=preload as=script dynamic preload half landed with #3805 in 269a831ea.

### #2365: fix(app-router): reject interception routes in static export (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Interception routes are rejected under `output: "export"`, as Next's export/index.ts throws.

### #2369: fix(app-router): allow force-static fallback params (@james-elicx)

- Decision: `tests-only`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- Why: force-static fallback params already behave (2f1305f56, #4881). The PR's `fallback-prefetch/[id]` fixture and Playwright case came over.

### #2558, fixes #2557: fix: keep rewrapped route handler requests cache-safe on Workers (@exKAZUu)

- Decision: `not-taken`.
- Fixed instead by: c2e10bc0e.
- Why: It drops the request proxy that Next.js keeps for `auto` handlers.

### #2560: fix(pages): preserve document import order (@james-elicx)

- Decision: `adapted`.
- Commit: b4933f094.
- What it does: _document, _app and the page load in that order.

### #2562: fix(pages): pass AppTree to page initial props (@james-elicx)

- Decision: `adapted`.
- Commit: b4933f094.
- What it does: `ctx.AppTree` is set on the nested ctx in every path.

### #2566: fix(pages): match Next.js script loader placement (@james-elicx)

- Decision: `adapted`.
- Commit: 269a831ea.
- What it does: Pages half: `<Script>` registers with a loader context; beforeInteractive scripts land in _document's Head with the nonce, other strategies are collected for NextScript.
- App Router half: landed later in 9c08fa3d8 (App beforeInteractive placement; review fixes in cc3d726e1). Tests: `tests/app-before-interactive-runtime.test.ts`, `tests/script.test.ts`.

### #2571: fix(pages): align React runtime behavior (@james-elicx)

- Decision: `adapted`.
- Commit: 269a831ea.
- What it does: Partial: dynamicIds and render-once on the client. The route announcer part was already in (fe78038cd).

### #2590: fix(app-router): preserve streamed document context (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A closing-token scanner places head/body injections, tracking raw-text elements across chunk boundaries (app-ssr-stream.ts).

### #2663, fixes #2661, #2662: fix: client-safe next/constants shim and memoized hot-path dynamic imports (@jlucaso1)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: The memoization half: per-request dynamic `import()` calls on the prod server go through memoized module loaders (closes #2662). The client-safe constants half was already in (182f1d910).

### #2789, fixes #2783: fix(isr/prerender): skip app page cache writes and prevent publishing error boundary artifact if there are render errors (@NriotHrreion)

- Decision: `superseded`.
- Why: Covered by #4542 and #4549 in the same commit, which close #2783 the way Next does.

### #2792, fixes #2779: fix(pages): preserve gSSP data response status and cookies (@iamhaseebn)

- Decision: `adapted`.
- Commit: b4933f094.
- What it does: Narrow remainder: gSSP status kept on `_next/data` responses, 204/205/304 sent bodyless.

### #2807: fix(config): reject invalid action body limits (@Boyeep)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: An invalid Server Actions `bodySizeLimit` fails config load with Next's message instead of a warning (config/next-config.ts).

### #2835, fixes #1541: fix(app-router): keep usePathname in sync across back/forward around shallow routing (@sensei-woo)

- Decision: `tests-only`.
- Commit: b84229de1.
- Why: Its back/forward e2e came over; defect 2 was already fixed, defect 1 is covered by the shallow-routing change of the same commit.

### #2894: fix(pages): preserve styled-jsx CSS ordering in SSR (@james-elicx)

- Decision: `adapted`.
- Commit: b4933f094.
- What it does: styled-jsx CSS order in SSR: shell styles at the end of head, later Suspense rules after #__next.

### #2912, fixes #2908: fix(headers): expose live view of headers to api (@NriotHrreion)

- Decision: `adapted`.
- Commit: c2e10bc0e.
- What it does: `headers()` is a live view that hides internal headers, so middleware writes show through; cookies() keeps its snapshot.

### #2916, fixes #2819: fix(cache): compare tag revalidation timestamps (@JamesbbBriz)

- Decision: `adapted`.
- Commit: b4176c843.
- What it does: Revalidated tags keep their timestamp and entries their production time, so only entries filled before the revalidation are stale (idea from the PR).

### #2936, fixes #2820: fix(cache): pending and completed cache invocation maps for use-cache (@NriotHrreion)

- Decision: `adapted`.
- Commit: b4176c843.
- What it does: Pending and completed 'use cache' invocations are tracked per request (design and tests from the PR).

### #2978: fix(build): consolidate import-meta URL handling (@james-elicx, draft)

- Decision: `superseded`.
- Why: Superseded by #3420 (c0f645ee4) for `fetch(new URL(asset, import.meta.url))` assets. Only its og-asset-ownership exports fix came over in 5b7edd741.

### #3004, fixes #2950: fix(prerender): static metadata route should be optimized by default (@NriotHrreion)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Generated metadata routes (opengraph-image.tsx etc.) are prerendered by default unless dynamic, without requiring "use cache" (metadata-route-response.ts).

### #3097: fix(cache): classify explicit io probes (@james-elicx)

- Decision: `adapted`.
- Commit: b4176c843.
- What it does: Partial: io() is a no-op inside cache scopes and legacy prerenders; the Cache Components cacheability setter exists but has no caller yet.

### #3099: fix(cache): reject unsafe unstable cache fills (@james-elicx)

- Decision: `adapted`.
- Commit: b4176c843.
- What it does: unstable_cache() rejects a fill that used dynamic APIs; its key moves to v5.

### #3189: fix(cloudflare): tolerate staged cache propagation (@james-elicx, draft)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: The Cloudflare CDN warm loop retries until every identity matches, tolerating staged propagation (packages/cloudflare/src/cdn-warm.ts).

### #3420: fix(server): serve fetch(new URL(file, import.meta.url)) assets in server code (@james-elicx, draft)

- Decision: `adapted`.
- Commit: c0f645ee4.
- What it does: `fetch(new URL("./file", import.meta.url))` and `readFile` of such URLs in server code load the asset on Node and Workers, as Next's edge sandbox serves them (Next test `edge-compiler-can-import-blob-assets`).

### #3422: fix(pages-router): render styled-jsx styles during SSR (@james-elicx, draft)

- Decision: `adapted`.
- Commit: b4933f094.
- What it does: styled-jsx styles render during Pages SSR (merged with #2220 and #2894).

### #3436: fix(nitro): honour outputFileTracingIncludes and outputFileTracingExcludes (@AhmedElBanna80)

- Decision: `adapted`.
- Commit: eb38c7c7c.
- What it does: Nitro honours outputFileTracingIncludes/Excludes per route, copying included files after Nitro's trace (build/nitro-trace-includes.ts, trace-glob.ts).

### #3464: feat(app-router): seed prerendered pages with their render observations (@james-elicx, draft)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Seeded entries are treated as prerendered (`prerendered: true`), so a query-bearing request can use them without a query-invariant render proof.
- Left out: The PR's render-observation seeding format was not taken; only the prerendered flag on seeding.

### #3652: perf(app-router): start the navigation RSC fetch before learning optimistic route templates (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: The navigation RSC fetch starts before the optimistic-route-template work (`createLiveNavigationFetch`, server/app-browser-navigation-response.ts), as Next's segment cache spawns the dynamic request in the same turn.

### #3657: perf(build): skip Pages Router client paths when pages/ has no page files (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Pages Router client paths are skipped when pages/ has no page files (`hasPagesRouterFiles`), and `documentOnly` routes skip auto prefetch.

### #3668: fix(navigation): render history restores against their own params (@james-elicx, draft)

- Decision: `tests-only`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- Why: The branch already renders history restores against their own params (`activateNavigationSnapshot()` in the restore `beforeCommit`, app-browser-entry.ts). The PR's e2e `use-params-history.spec.ts` and fixture came over; its `notify:false` commit did not.

### #3669, fixes #3638: test(pages): pin case-sensitive /_next/data route recognition (@Yi-111-a)

- Decision: `tests-only`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- Why: Case variants of `/_next/data/` were already rejected (exact-case `startsWith`). The PR's case-variant tests came over.

### #3741, fixes #3740: fix(image): serve /_next/image on Nitro production builds and honor images.minimumCacheTTL (@AhmedElBanna80)

- Decision: `adapted`.
- Commit: eb38c7c7c.
- What it does: Idea adapted: /_next/image answers the image on Nitro instead of a 302.

### #3747, fixes #3746: fix(nitro): trace React so bundled CommonJS dependencies share one copy (@AhmedElBanna80)

- Decision: `adapted`.
- Commit: eb38c7c7c.
- What it does: Idea adapted: React is named in Nitro traceDeps so a bundled CommonJS require shares the server's copy (`resolveNitroTraceDeps`, index.ts).

### #3760, fixes #3757: fix(build): honour JSON import attributes on files without a .json extension (@AhmedElBanna80)

- Decision: `adapted`.
- Commit: c0f645ee4.
- What it does: `with { type: "json" }` works on files without a .json extension.

### #3766, fixes #3765: fix(nitro): serve bundles under an absolute assetPrefix's path (@AhmedElBanna80)

- Decision: `adapted`.
- Commit: eb38c7c7c.
- What it does: Idea adapted: Nitro serves build assets under an absolute assetPrefix's path.

### #3771, fixes #3428: fix(pages-router): render app/not-found for a hybrid Pages notFound (@AhmedElBanna80)

- Decision: `adapted`.
- Commit: b4933f094.
- What it does: Its diff was applied as is: a hybrid Pages notFound renders app/not-found with the source Cache-Control.

### #3787, fixes #3680: fix(app-router): build the route-miss 404 from app/ alone (@james-elicx)

- Decision: `adapted`.
- Commit: c2e10bc0e.
- What it does: Partial: with app/layout, the actions of app/layout and app/not-found are owned by every path, so an action on a route-miss page runs.

### #3788, fixes #3725: fix(app-router): keep an ancestor loading.tsx outside a shared layout on navigation (@james-elicx)

- Decision: `adapted`.
- Commit: fc7322418.
- What it does: An ancestor loading.tsx outside a shared layout keeps its boundary on navigation (`resolveLoadingResetKey`), on top of #4220.

### #3794: fix(metadata): return status and redirect responses when metadata routes call notFound() or redirect() (@james-elicx)

- Decision: `adapted`.
- Commit: c2e10bc0e.
- What it does: notFound(), forbidden(), unauthorized() and redirect() in a metadata route return their status or redirect.

### #3799: fix(app-router): keep a mounted loading boundary when committing a prefetched loading shell (@james-elicx)

- Decision: `adapted`.
- Commit: 4f985e7a2.
- What it does: A mounted loading boundary under the same key is not shown again when a prefetched loading shell commits (route tree segments in the manifest, loading-shell tree position, shown-segment-fallbacks registry). Ports the e2e ancestor-loading-prefetch.

### #3800: fix(metadata): let metadata routes set cookies and send them on the response (@james-elicx)

- Decision: `adapted`.
- Commit: c2e10bc0e.
- What it does: Cookies a metadata route sets reach the response.

### #3805: fix(dynamic): port Next.js react-loadable for Pages Router next/dynamic (@james-elicx)

- Decision: `adapted`.
- Commit: 269a831ea.
- What it does: Pages Router next/dynamic is a port of Next's react-loadable (loadableGenerated keys, dynamicIds in `__NEXT_DATA__`, LoadableContext).

### #3834: fix(pages): match client config rules against the locale-prefixed pathname (@james-elicx)

- Decision: `adapted`.
- Commit: 269a831ea.
- What it does: Pages config rules match the locale-prefixed pathname, as Next's processRoutes does; relative destinations carry the basePath.

### #3837: fix(pages): redirect each i18n domain's default locale to that domain (@james-elicx)

- Decision: `adapted`.
- Commit: 269a831ea.
- What it does: Each i18n domain's default locale redirects to that domain before the global default rule.

### #3849: fix(build): reject request APIs imported under a "use client" boundary (@james-elicx, draft)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Request and cache APIs (`next/headers`, `next/root-params`, `after`, `revalidatePath`, `cacheLife`, `cacheTag`) imported under a "use client" boundary fail the build, as Next's `assert_client_graph` (react_server_components.rs) does (plugins/client-graph-server-apis.ts).

### #3864: fix(build): allow server-only in "use cache" modules a Client Component imports (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: `server-only` in a "use cache" module a Client Component imports no longer fails the client build; Next skips both `use server` and `use cache` modules.

### #3865: fix(build): check Pages Router modules for request and cache APIs (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: The #3849 check also covers Pages Router modules (Pages roots, SSR-environment roots), as Next applies it to the Pages compile.

### #3908: fix(pages): keep trailing index segments in data URLs (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: `/_next/data/<id>/blog/index.json` keeps the trailing index segment: pages-data-route.ts denormalizes like Next's `denormalizePagePath` (only a leading `/index/`).
- Follow-up: ca54776cc keys the cacheability manifest by the page the data route renders (`blog/index.json` reads `/blog/index`, not `/blog`), `server/cacheability-manifest.ts`, test `tests/cacheability-manifest.test.ts`.

### #3909: fix(pages): run middleware before the stale data 404 (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Middleware runs before the stale-buildId data 404 in dev and prod, as Next's router-server does, not only with `skipProxyUrlNormalize`.

### #3912: fix(pages): answer middleware data misses with a 404 (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A middleware app's `_next/data` miss answers 404 instead of 200 `{}` (pages-request-pipeline.ts, dev-server.ts), as Next's router-server does.

### #3916: fix(redirects): stop host captures from moving an external redirect to another host (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Host captures are percent-encoded in external redirect authorities, as rewrites already were. This differs from Next (verbatim substitution) and is recorded in docs/reference/differences.mdx.

### #4000: fix(pages-router): keep interpolated dynamic routes that resolve to // paths on the app origin (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: An interpolated dynamic href that resolves to a `//` path stays on the app origin instead of being treated as protocol-relative (shims/router.ts, url-utils.ts).

### #4003: fix(pages-router): navigate interpolated // catch-all paths behind a basePath or locale prefix like Next.js (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Same as #4000 behind a basePath or locale prefix (popstate, route-regex query, history `as`, link.tsx), as Next does.

### #4056: fix(pages): let API route headers override middleware headers (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Pages API route headers win over middleware's in the hybrid bridge (app-pages-bridge.ts), as Next sets middleware headers on `res` before the handler.

### #4077: fix(pages): port patchSetHeaderWithCookieSupport to Pages responses (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Ports Next's `patchSetHeaderWithCookieSupport` (server/lib/patch-set-header.ts) to Pages responses: middleware cookies are merged, `setHeader` after send is a no-op.

### #4078: fix(pages): keep a thrown API route's headers on its 500 response (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Reduced scope: the headline case (headers before the first write kept on the 500) was already on the branch; the remaining thrown-after-headers cases came over.

### #4079: fix(pages): append edge API route headers after middleware's (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Edge API route headers are appended after middleware's (`res.appendHeader` semantics of next-server.ts) instead of replacing them.

### #4149: fix(app-router): hold prefetches for a revalidation cooldown after revalidating Server Actions (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Prefetches wait a revalidation cooldown after a revalidating Server Action (Next `segment-cache/scheduler.ts` REVALIDATION_COOLDOWN_MS); the branch's static/dynamic prefetch cache split is kept.

### #4217, fixes #3604: fix(app-router): reload when the Server Action client chunk fails to load (@Gourav224)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: When the lazy Server Action client chunk fails to load (after a deploy), the page reloads instead of failing every action (closes #3604).

### #4277: fix(cache): check a fetch read's own tags, not only the ones its entry carries (@james-elicx, draft)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A fetch read checks its own tags plus soft tags, like Next's incremental-cache `combinedTags` (MemoryCacheHandler, KV and Response Store adapters).

### #4330, fixes #4302: fix(build): resolve the next-js export condition with Cache Components (@james-elicx)

- Decision: `adapted`.
- Commit: c0f645ee4.
- What it does: With Cache Components the `next-js` export condition is resolved in server and browser bundles, like webpack-config.ts.

### #4368: fix(pages-api): send res.json() through res.send() like Next.js's sendJson() (@james-elicx)

- Decision: `adapted`.
- Commit: b4933f094.
- What it does: `res.json()` goes through `res.send()` like Next's sendJson().

### #4371: fix(pages-router): drain a rejected API request body before answering (@james-elicx)

- Decision: `adapted`.
- Commit: b4933f094.
- What it does: A rejected Pages API request body is drained before answering.

### #4395: fix(app-router): render an action redirect from a refresh that committed while the action ran (@ash1day)

- Decision: `adapted`.
- Commit: b84229de1.
- What it does: A Server Action redirect renders after another action's refresh committed while it ran.

### #4396: fix(prerender): skip middleware when rendering filesystem paths for the build (@ash1day)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Middleware does not run when the build prerenders filesystem paths (App and Pages), as Next's static generation runs none.

### #4403, fixes #4397: fix(app-router): intercept from a source middleware redirects to its public URL (@james-elicx)

- Decision: `adapted`.
- Commit: c2e10bc0e.
- What it does: When middleware redirects an interception source, vinext follows that one same-origin redirect so the modal renders; anything else answers 404.

### #4410, fixes #4394: fix(app-router): answer 500 and render the right boundary for errors before the shell (@Gourav224)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Part 2 only: an error before the shell renders the boundary above a throwing layout (closes #4394). Part 1 was already on the branch (768fd9d87).

### #4475: fix(build): fail the build on render errors during prerendering (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A render error caught during prerendering fails the build like next build (server/prerender-render-error.ts).

### #4494: perf: overlap independent awaits on navigation, prefetch, and Pages dev render (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Partial: only the router.prefetch overlap of the prefetch-policy import and the route-owner preload.
- Left out: The navigation-fetch half is #3652's; the Pages dev-render half was not taken.

### #4542: fix(app-router): never store a runtime ISR render that reported an error (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A runtime ISR render that reported an error is never stored; the previous entry is kept (app-page-cache-finalizer.ts).

### #4549: fix(app-router): fail an on-demand revalidation whose render reported an error (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: An on-demand revalidation whose render reported an error answers 500 and keeps the previous entry (`keepPreviousAppPageEntry`).

### #4552: fix(build): resolve optimized barrel entries through Vite (@Tiscs)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: optimizePackageImports resolves barrel entries through Vite (`this.resolve`, dev prebundle ids) with per-importer origins instead of an environment-wide map, and guards optimized packages left external on the server.

### #4574, fixes #4573: fix(app-router): queue router.refresh() behind an in-flight navigation (@james-elicx)

- Decision: `adapted`.
- Commit: b84229de1.
- What it does: router.refresh() queues behind an in-flight navigation and refreshes where it landed (app-browser-refresh-queue.ts).

### #4575: fix(app-router): settle a queued refresh when the document load starts (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A queued refresh settles when the router's document load actually starts (app-browser-document-load.ts), on top of the #4574 refresh queue (b84229de1). Part of #4573.

### #4623: fix(app-router): only admit generated params that supply every route param (@james-elicx, draft)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A parallel slot's generateStaticParams row must supply every route param; a row that omits a parent param no longer admits any value (`areStaticParamsAllowed`, app-page-request.ts).

### #4646: fix(app-router): reject inline "use server" functions in client modules like Next.js (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Inline "use server" functions in client modules are rejected like Next's server_actions.rs.

### #4647: fix(app-router): reject server-only exports from "use client" pages, layouts and routes like Next.js (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: `metadata`, `generateMetadata` and `generateStaticParams` exported from "use client" pages, layouts and routes are rejected (plugins/app-client-entry-exports.ts).

### #4654, fixes #4538: fix: drop stale framing from decoded fetch cache responses (@vincent-lxc)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Decoded fetch-cache responses drop content-encoding, content-length and transfer-encoding framing (shims/fetch-cache.ts).

### #4655, fixes #4596: fix(app-router): store only the renderer's Link header on prerendered pages (@vincent-lxc)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Build prerenders store only the renderer's Link header, not config/middleware Link values that are applied again at serve time.

### #4663: fix: store a Cache Components client page that reads searchParams as static (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A Cache Components client page that reads searchParams is stored as static; the gap documented in docs/reference/differences.mdx is removed.

### #4665: feat(app-router): prefetch static shells of pages under loading.tsx (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Pages under loading.tsx get a static-shell prefetch, not only the loading shell; applied on top of the branch's `canPrefetchPage`/`isReusablePage` split in shims/internal/app-route-prefetch-policy.ts.

### #4670: fix(cache-components): leave soon-stale caches out of shells (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Partial: only the missing half, soon-stale entries left out of the resume data cache (shims/resume-data-cache.ts). The cache-runtime half was already in (2e0139a89).

### #4671: fix(cache-components): prefetch static shells of pages under root params (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Pages under root params get static-shell prefetches (prefetch policy no longer gates on `requiresRouteTreePrefetch`).

### #4672: fix(cache-components): prefetch static shells of dynamic routes with parallel slots (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Dynamic routes with parallel slots get static-shell prefetches.

### #4673: fix(cache-components): hang a static render's client page searchParams (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A static render's client page searchParams hang (`createClientPageSearchParamsHang`) instead of rejecting with a bailout, like Next's makeHangingSearchParams.

### #4700: fix(fetch-cache): preserve stale responses after synchronous refetch failures (@itsrayeedscodespace)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A synchronous throw from a background refetch keeps the stale response instead of a second foreground fetch (shims/fetch-cache.ts).

### #4744: fix(app-router): reuse prefetches whose route owns none of the mounted slots that changed (@rikbrown)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A prefetch is reused when the slots the target route owns agree with the mounted ones; slots the route does not own no longer force a miss (`isPrefetchCacheEntryCompatibleWithMountedSlots`, shims/app-router-navigation.ts). Next keys prefetches by URL, not by mounted slots.

### #4745: fix(app-router): keep a Route Handler's browser Cache-Control when its request path differs from its cache path (@rikbrown)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A Route Handler keeps its own browser Cache-Control when its request path differs from its cache path (after a rewrite).

### #4746: fix(prerender): don't render dynamically configured routes for their generateStaticParams paths (@ash1day)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A force-dynamic or revalidate=0 route is not rendered for its generateStaticParams paths at build (build/prerender.ts), as Next's create-component-tree.tsx skips it.

### #4751: fix(config): drop the slash before a redirect's repeat param that matched nothing (@ash1day)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A redirect drops the slash before a repeat param that matched nothing (`/old` -> `/new`, not `/new/`), via `execConfigSource` (config-matchers.ts).

### #4753: fix(metadata): render the Open Graph tags of each type like Next.js (@ash1day)

- Decision: `adapted`.
- Commit: 3031c8a99.
- What it does: Open Graph tags of each og:type render in Next 16.4.6's order; an unknown type throws.

### #4755: fix(metadata): build robots directives like Next.js (@ash1day)

- Decision: `adapted`.
- Commit: 3031c8a99.
- What it does: Robots directives are built like Next's `resolveRobotsValue`, googleBot included.

### #4772, fixes #4742: fix(routing): handle missing convention symlink targets (@NeilPant)

- Decision: `tests-only`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- Why: Convention lookups already use `fs.existsSync`, which skips dangling symlinks; the PR's tests came over (closes #4742).

### #4777, fixes #4769: fix(image): honor custom advertised optimizer paths (@Duo-ee)

- Decision: `adapted`.
- Commit: 67ed4227b.
- What it does: `images.path` is the prefix next/image's default loader emits, under basePath like Next.

### #4793: fix(app-router): report errors caught by the default global-error boundary (@rikbrown)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Errors caught by the default global-error boundary are reported as the implicit root boundary.

### #4817, fixes #4416: fix(pages): preserve bodyless middleware prefetch responses (@Tibefox)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Pages part: bodyless (204/205/304) middleware prefetch responses no longer throw in `fetchUncachedPagesData` (pages-data-fetch-dedup.ts).
- Remaining parts: ca54776cc (round-4 commit), per the F dev's report.

### #4819, fixes #4741: Deduplicate server-inserted HTML in prerendered pages (@zitihc)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Server-inserted HTML is emitted once per shell in prerendered pages (per-callback dedupe in app-ssr-entry.ts / navigation-context-state.ts).

### #4820, fixes #4710: fix(app-router): report render errors outside the work unit (@zitihc)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Render errors are reported outside the render work unit (`workUnitAsyncStorage.exit`), as Next's instrumentation hooks do.
- Note: the work-unit exit comes from vercel/next.js#101597, which is post-16.4.6. Kept because it follows canary and fixes #4710; the code comment says so.

### #4821, fixes #4144: fix(app-router): replay HMR updates received before bootstrap (@zitihc)

- Decision: `tests-only`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- Why: Fixes #4144, already fixed by 6da8cfa3f (HMR update before hydration), which had no test. The PR's Playwright case came over.

### #4823, fixes #4464: test(app-router): cover prerendering after a caught cache error (@zitihc)

- Decision: `tests-only`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- Why: Prerendering after a caught `use cache` error already works; the PR's `caught/[id]` fixture and test (tests/use-cache-caught-error-prerender.test.ts) came over.

### #4824, fixes #4768: test(routing): cover static route precedence after rewrites (@zitihc)

- Decision: `tests-only`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- Why: Its eight static-precedence-after-rewrite cases came over; #4768 was already handled.

### #4834: fix(cloudflare): regenerate a data entry read in a static shell (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: The Cloudflare Response Store regenerates a data entry read in a static shell instead of throwing "did not rewrite data key".

### #4901: fix(build): compile service workers registered with new URL() like Next.js 16.4 (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Service workers registered with `new URL(..., import.meta.url)` are compiled like Next.js 16.4, with Turbopack's xxh3 names instead of the PR's truncated SHA-256.

### #4909: fix(instrumentation): read instrumentationClientInject hooks per transition and isolate their errors (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: instrumentationClientInject hooks are read per transition and their errors isolated.

### #4912: fix(tracing): trace route module loading and preparation like Next.js 16.4 (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: App side: "load route module" and "prepare route module" spans like Next's load-components.ts and route-module.ts.
- Left out: The Pages side was not taken.

### #4922: feat(app-router): support experimental.useOffline and next/offline (@luigiplr)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: `experimental.useOffline` and `next/offline` are implemented like Next's client/components/offline.ts.

### #4985: fix(tracing): insert a Next.request root span around middleware like Next.js 16.4 (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A `Next.request` root span wraps middleware and the trace context is forwarded to the render, as server/web/adapter.ts does.

### #4996: fix(app-router): let a route group's slot page take a URL before a later sibling folder's page (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A route group's slot page takes a URL before a later sibling folder's page (`discoverSlotSubRoutes`, routing/app-route-graph.ts), following Turbopack's app_structure.rs.

### #4997: fix(app-router): fill a synthetic route's sibling slot with its pattern-compatible page (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A synthetic route's sibling slot is filled with its pattern-compatible catch-all page (`findSlotCatchAllPage`), as Next's normalize-catchall-routes does.

### #4999: fix(app-router): scroll only to a parallel route the navigation rendered, and drop a layout-less segment's slots (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Scroll goes only to a parallel route the navigation rendered, and a layout-less segment's slots are dropped; redesigned onto the branch's per-slot scroll targets instead of the PR's wiring.

### #5032: fix(metadata): run file image generators in loader-tree order and place slot not-founds by their folders (@alcora-dev)

- Decision: `adapted`.
- Commit: 3031c8a99.
- What it does: File image generators run in loader-tree order; a failing hidden image file fails the head before user code.

### #5033: fix(metadata): resolve the branch's image files before any generateMetadata runs (@alcora-dev)

- Decision: `adapted`.
- Commit: 3031c8a99.
- What it does: A branch's image files resolve before any generateMetadata runs.

### #5035: fix(metadata): pass slot, intercept and not-found file images to generateMetadata's parent (@alcora-dev)

- Decision: `adapted`.
- Commit: 3031c8a99.
- What it does: Slot, intercept and not-found file images reach generateMetadata's parent, located by the page's directory segments instead of the PR's new folderSegments field.

### #5052, fixes #5051: fix(app-router): link the root layout's CSS ahead of client component CSS (@alcora-dev)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: The root layout's CSS is linked ahead of client component CSS (closes #5051).

### #5058: fix(pages-router): sign preview data as an HS256 JWT like Next.js (@james-elicx)

- Decision: `adapted`.
- Commit: c2e10bc0e.
- What it does: Pages preview data is an HS256 JWT with iat/exp checks, like Next's fast-jwt api-resolver.ts.

### #5059: fix(pages-router): render NextScript without a wrapper element like Next.js (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: NextScript renders its scripts without the placeholder `<span>` wrapper, so they are siblings of `__NEXT_DATA__` like Next.

### #5060: fix(app-router): reject an invalid segment revalidate value like next build (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: An invalid segment `revalidate` value fails the build and throws in dev like Next (app-segment-config.ts, patch-fetch.ts).

### #5061: fix(script): mark Pages Router scripts with data-nscript like Next.js (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Pages Router scripts carry `data-nscript` like Next's client/script.tsx and pages/_document.tsx (shims/script.tsx).

### #5062: fix(pages-router): import _document and _app before the page like Next.js (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: `_document` and `_app` are imported before the page (and instrumentation initializers in that order) in the Pages server entry and dev server.

### #5065: fix(turbopack): run turbopack.rules webpack loaders (@james-elicx, draft)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: `turbopack.rules` webpack loaders run (plugins/turbopack-loaders.ts, `extractTurbopackRules` in next-config.ts); `vinext check` no longer reports them ignored.

### #5067: fix(turbopack): support turbopack.rules module types (@james-elicx, draft)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: `turbopack.rules` module types (`raw`, `text`, `bytes`, `json`, `ecmascript`, `typescript`, `asset`) on top of #5065.

### #5069: fix(build): fail on an unresolved @next/codemod comment like Next.js (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: An unresolved `@next-codemod-error` comment fails the build like Next's `lint_codemod_comments.rs`.

### #5071: fix(css): report Next's install-sass message when sass is missing (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A missing `sass` package reports Next's install-sass message.

### #5072: fix(deploy): link each stylesheet once with a deployment ID (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Stylesheets referenced from JS keep the `?dpl=` deployment ID, so the preload helper no longer adds a second, unversioned link (utils/built-asset-url.ts).

### #5075: fix(build): honour compiler.emotion (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: `compiler.emotion` is honoured through Next's SWC options (`@emotion/react` import source); `vinext check` lists it supported.

### #5076: test(e2e): build monorepo deploy fixtures from their Next.js project directory (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Deploy-suite harness: monorepo fixtures build from their Next.js project directory.

### #5077: fix(build): name client import.meta.url from the workspace root and percent-encode it like Turbopack (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Client `import.meta.url` is named from the workspace root (port of Next's lib/find-root.ts) and percent-encoded like Turbopack.

### #5082: fix(check): compare slash paths when detecting symlinked route directories (@shulaoda)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: `vinext check` compares slash paths when detecting symlinked route directories (Windows).

### #5086: test: resolve temp roots with fs.realpathSync.native (@shulaoda)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Partial: temp roots resolved with `fs.realpathSync.native` in the tests that need it.

### #5087: fix(app-router): answer a re-forwarded Server Action with action-not-found (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A re-forwarded Server Action answers action-not-found instead of `{}` 200 (app-action-forwarding.ts), as action-handler.ts does.

### #5089: fix(dev): give dynamic image imports in web workers the StaticImageData shape (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: In dev, dynamic image imports inside web workers get the `StaticImageData` shape, as the worker build already did.

### #5100: fix(app-router): catch a named slot's error in its owning segment's error boundary (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A named slot's error is caught by its owning segment's error boundary (app-page-route-wiring.tsx), as create-component-tree.tsx passes `error` to every slot.

### #5101: fix(app-router): keep a layout's own page on a soft navigation to a slot-only URL (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A layout's own page stays bound to its children slot on a soft navigation to a slot-only URL.

### #5102: feat(app-router): support experimental.explicitParallelRouteChildren (@james-elicx, draft)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: `experimental.explicitParallelRouteChildren` is supported in routing and the RSC manifest, not only to derive strict route matching.

### #5103: fix(app-router): render no access boundaries for a layout without a children slot (@james-elicx, draft)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A layout without a children slot renders no not-found/forbidden/unauthorized boundaries, as create-component-tree.tsx attaches them only to the children router.

### #5106: fix(pages-router): mark getStaticProps props with __N_SSG like Next.js (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: getStaticProps props carry `__N_SSG` (`STATIC_PROPS_ID`) like Next, in pages-page-data.ts and dev-server.ts.

### #5107: fix(pages-router): keep the request pathname in a rewritten Pages API route's req.url (@james-elicx, draft)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A rewritten Pages API route's `req.url` keeps the request pathname, not the rewrite target (pages-api-route.ts).

### #5108: fix(prod-server): discard an unread request body once the response finishes (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: The prod server discards an unread request body once the response finishes, so keep-alive does not stall after a 413.

### #5109: fix(e2e): wait for the deploy-suite server without rendering a request (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Deploy-suite harness: wait for the server without rendering `/`.

### #5110: fix(app-router): report two pages resolving to the same path in Next.js's wording (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Two pages resolving to the same path are reported in Next's wording (`validateDuplicatePages`).

### #5111: fix(middleware): fail the build on a runtime segment config in proxy.ts like Next.js (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A `runtime` segment config in proxy.ts fails the build with Next's message (get-page-static-info.ts).

### #5112: fix(app-router): render a layout while its sync use() page suspends without loading UI (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A layout renders while its sync `use()` page suspends without loading UI (app-page-element-builder.ts).

### #5113: fix(pages-router): fetch a fallback page's data in the visible locale on hydration (@james-elicx)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A fallback page's data is fetched in the visible locale on hydration (shims/router.ts).

### #5114: fix(build): fail on TypeScript in a dependency outside transpilePackages like Next.js (@james-elicx, draft)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Partial: TypeScript in a dependency outside `transpilePackages` fails the build like Next ("Unknown module type"); the PR's rejection is narrower than Next's, never wider.

### #5115: fix(app-router): fail the build for a non-leaf parallel slot without a default under loose route matching (@james-elicx, draft)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Under loose route matching, a non-leaf parallel slot without default.tsx fails the build (routing/missing-parallel-route-default.ts).

### #5116: fix(config): fail on the removed experimental.turbopackPersistentCaching options like Next.js (@james-elicx, draft)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: The removed `experimental.turbopackPersistentCaching` options fail config load like Next.

### #5117: fix(app-router): fail an RSC render on an invalid router state tree and accept Next.js _rsc hashes (@james-elicx, draft)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: An invalid `Next-Router-State-Tree` fails the RSC render and Next's `_rsc` hashes are accepted (app-router-state-tree-header.ts, app-rsc-cache-busting.ts).

### #5118: fix(app-router): omit the client-only hooks from the react-server next/navigation like Next.js (@james-elicx, draft)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: The react-server `next/navigation` no longer exports the client-only hooks, as Next's react-server entry does.

### #5122: fix(pages-router): serve TRACE requests on the Pages production server (@alcora-dev)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: The Pages production handler maps TRACE through `toFetchRequestMethod`, so TRACE no longer 500s (prod-server.ts).

### #5124: test(routing): exercise nested root-param getters on Windows (@MadhurBagdare)

- Decision: `tests-only`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- Why: Its nested root-param getter test came over; the Windows CI job change did not.

### #5126, fixes #5043: test(app-router): cover dynamic interception across dev route rebuilds (@MadhurBagdare)

- Decision: `tests-only`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- Why: Its dev route-rebuild interception spec came over; #5043 was already not applicable on the branch.

### #5129, fixes #5128: fix(optimize-imports): analyze TypeScript barrels in optimizePackageImports (@alcora-dev)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: TypeScript barrels are parsed as TypeScript in optimizePackageImports, so their export map is no longer empty.

### #5134, fixes #5131: fix(build): ship outputFileTracingIncludes and drop outputFileTracingExcludes in Nitro and standalone output (@alcora-dev)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: `outputFileTracingIncludes` are shipped and `outputFileTracingExcludes` dropped in standalone output (build/output-file-tracing.ts); the Nitro side is eb38c7c7c.

### #5137: fix(cache): preserve HEAD responses when body cleanup fails (@naman-sharma12345)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: A HEAD response survives a failing body cleanup in the ISR coalescer (isr-cache.ts).

### #5139: fix(config): capture value-less has conditions and group-less host regexes in redirects and rewrites (@cleissonom)

- Decision: `adapted`.
- Commit: 5b7edd741 (round commit; the PR's author is a co-author).
- What it does: Value-less `has` conditions and group-less host regexes capture params like Next's prepare-destination.ts matchHas.

### #2935: fix(app-router): preserve route runtime boundaries (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: Edge routes get their own module copies with `NEXT_RUNTIME="edge"` and Edge-specific Server Action references, instead of one bundle hardcoding `nodejs` for every server environment (Next stamps each route's runtime). Tests: `tests/app-route-runtime*.test.ts`.
- Review fix (cc3d726e1): an MDX route's segment config is read from the `mdxjsEsm` nodes @mdx-js/mdx produces (`build/app-route-runtime.ts:19`); the line scanner is removed.

### #3591: perf(dev): pre-include multi-stage host entry dependencies in the rsc optimizer (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: The rsc dep optimizer pre-includes the multi-stage host entry's dependencies (`plugins/host-entry-optimize-deps.ts`), avoiding a re-optimization on first request. Tests: `tests/host-entry-optimize-deps*.test.ts`.

### #3592: perf(plugins): skip module identity rewrites in RSC scan builds and share dependency rewrites (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: import-meta-url skips module identity rewrites in RSC scan builds and caches dependency rewrites per kind. Test: `tests/import-meta-url.test.ts`.

### #3593: perf(build): offload large pure dependency transforms to worker threads (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: Large pure dependency transforms run on worker threads (`plugins/transform-offload*.ts`). Tests: `tests/transform-offload.test.ts`, `tests/transform-offload-plugins.test.ts`.

### #3595: perf(dev): pre-transform static imports in rsc/ssr environments (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: Static imports are pre-transformed in the rsc/ssr dev environments. Test: `tests/server-env-pretransform-requests.test.ts`.

### #3845: fix: give stored pages Next.js's content ETag and support generateEtags: false (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: The Response Store stores Next's FNV-1a content ETag, honours `generateEtags: false`, and stops answering 304 for RSC and Pages data. Tests: `tests/http-conditional.test.ts`, `packages/cloudflare/tests/response-store-adapter.e2e.test.ts`.

### #4514: fix(init): add vinext output directories to create-next-app's ESLint ignores (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: init adds vinext's output directories to the ESLint `globalIgnores` create-next-app writes. Test: `tests/init-eslint-ignores.test.ts`.

### #4568: chore(deps): bump @vitejs/plugin-rsc to 0.5.39 (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: @vitejs/plugin-rsc 0.5.39 in the catalog, lockfile and peer range. Test: `tests/plugin-rsc-version.test.ts`.

### #4569: refactor(actions): reject foreign server references through plugin-rsc's onServerReference (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: Foreign server references are rejected through plugin-rsc's `onServerReference` instead of a Proxy over the server manifest. Tests: `tests/app-server-action-execution.test.ts`, `tests/app-server-action-runtime.test.ts`.

### #4571: chore(deps): drop workarounds for @vitejs/plugin-rsc releases below 0.5.39 (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: Drops the scan-build glob imports workaround, `needsAppReactServerDom` and the use-cache encode guard that plugin-rsc below 0.5.39 needed. Tests: `tests/rsc-scan-glob-imports.test.ts`, `tests/plugin-rsc-version.test.ts`.

### #4582: fix(init): upgrade a declared @types/node that Vite 8 cannot peer with (@johnhenry)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: init raises a declared `@types/node` below Vite 8's peer floor before installing. Test: `tests/init.test.ts`.

### #4644: fix(pages-router): strip data exports from _app and _error in client builds (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: `vinext:strip-server-exports` no longer skips `_app` and `_error`, as Next's client data-export transform runs on every file under pages/. Test: `tests/pages-app-error-data-exports.test.ts`.

### #4822, fixes #4743: fix(font): emit Google fallback preload metadata in Pages Router (@zitihc)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: Pages font preloads carry Next's `data-next-font` marker (`size-adjust` or empty, pages/_document.tsx). Tests: `tests/pages-router-font-google-prod.test.ts` ("renders Pages font preloads with Next.js's data-next-font marker"), `tests/font-google.test.ts`.

### #4910: feat(instrumentation): pass a router transition start event with instrumentationClientRouterTransitionEvents (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: With `instrumentationClientRouterTransitionEvents`, `onRouterTransitionStart` receives a transition event, as in Next.js 16.4.6. Test: `tests/instrumentation.test.ts`.

### #5121: chore(deps): upgrade Vite+ to 1.9.0 (@fengmk2)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: vite-plus 1.9.0 and vitest 5.1.2 in the catalog and lockfile.
- Lockfile: `vite-plus-core@8.4.0`, `yuku@0.29.0`, `magic-string@1.4.5`, `napi-windows-process-start-time@0.1.0` and `source-map-js@1.3.0` are transitive dependencies of the upgrade and match upstream's lock. A duplicated magic-string entry was dropped in 2ca49b945.

### #3844: fix: redirect the basePath root to its trailing-slash form like Next.js (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: `basePathRootRedirect` (request-pipeline.ts) adds Next's priority internal redirect from `basePath` to `basePath/` with trailingSlash (load-custom-routes.ts). Tests: `tests/request-pipeline.test.ts`, `pages-router-basepath/trailing-slash.spec.ts`.

### #3848: fix(i18n): match later rewrite chain rules against the previous destination as-is (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: Later rules of a rewrite chain match the previous destination as is, instead of re-normalizing it, as resolve-routes.ts does. Tests: `tests/pages-request-pipeline.test.ts`, `tests/pages-i18n-prod.test.ts`.

### #4117: fix(config): drop the unprefixed i18n copy of redirects and rewrites (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: `applyLocaleToRoutes` no longer keeps an unprefixed copy of redirects and rewrites (headers already dropped it), and the client splices the default locale in before matching (`shims/client-locale.ts`). Tests: `tests/hybrid-i18n-api-handoff.test.ts`, e2e `i18n-locale-case-config.spec.ts`.

### #3666: fix(dev): route the bare basePath and requests outside it (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: The dev server routes the bare basePath and requests outside it like Next (`server/dev-base-path.ts`) instead of leaving them to Vite's base middleware. Test: `tests/dev-basepath-outside.test.ts`.

### #4653, fixes #4537: fix: drop x-middleware-set-cookie from client responses (@vincent-lxc)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author).
- What it does: `x-middleware-set-cookie` is dropped from every client response (`utils/protocol-headers.ts`, prod-server, worker-utils), as Next's send-response never writes it. Tests: `tests/prod-server-logs.test.ts`, `tests/request-pipeline.test.ts`.

### #4497: fix(prerender): render the build's 404 page directly instead of through routing (@james-elicx)

- Decision: `adapted`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- What it does: The build prerenders the App 404 page by rendering it directly, not by requesting an unmatched path through routing. `build/prerender.ts`.

### #4502: fix(prerender): render the Pages 404 page directly in Worker-entry and hybrid builds (@james-elicx)

- Decision: `adapted`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- What it does: Same as #4497 for the Pages 404 in Worker-entry and hybrid builds. `build/prerender.ts`.

### #2855: fix(cache): support segment prefetch inlining (@james-elicx)

- Decision: `adapted`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- What it does: The build measures each segment's prefetch size and writes Next's inlining hints, so small segments ride along with their parent. Test: `tests/prerender.test.ts`.

### #5135: fix(routing): return a plain-text 404 for subresource requests to unmatched paths (@alcora-dev)

- Decision: `adapted`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author); the branch already answered part of this in c2e10bc0e.
- What it does: A subresource request (script, style, image) to an unmatched path gets a plain-text 404 instead of the rendered not-found page. Tests: `tests/app-rsc-handler.test.ts`, `tests/app-router-production-server.test.ts`.

### #5125: fix(dev): coalesce watcher-driven route rescans (@MadhurBagdare)

- Decision: `adapted`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- What it does: File-watcher events that arrive together trigger one route rescan instead of one per event. Test: `tests/dev-route-rescan.test.ts`.

### #5138: fix(cloudflare): detect namespace imports in viteConfigHasCloudflarePlugin (@ElNeMeR70)

- Decision: `adapted`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- What it does: `import * as cf from "@cloudflare/vite-plugin"` counts as the Cloudflare plugin being configured. Test: `tests/deploy.test.ts`.

### #5097: fix(image): reject a local src with a query string when images.localPatterns is unset (@james-elicx)

- Decision: `adapted`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- What it does: Like Next's image-config check, a local `src` with a query string is rejected unless `images.localPatterns` allows it. Tests: `tests/image-src-query-local-patterns.test.ts`, `tests/image-component.test.ts`.

### #4712: feat(image): warn for lazy LCP images using the painted element (@kiyohara1021)

- Decision: `adapted`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- What it does: The dev lazy-LCP warning keys by the painted element (canary 2471a50) instead of the URL, so two images sharing a src no longer give a false or missed warning. Test: `tests/image-lcp.test.ts`.
- Why taken though canary: 16.4.6 already has this warning and keys it by URL; this fixes a wrong result of an existing dev-only warning. Rule applied to canary ports: a canary bug fix to 16.4.6 behaviour is taken, a canary feature is not (see #4676, a new warning, not taken).

### #4556: fix(image): answer 413 past images.maximumResponseBody for every source type (@james-elicx)

- Decision: `adapted`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- What it does: Local, remote and pass-through sources all answer 413 past `images.maximumResponseBody`. Tests: `tests/e2e/cloudflare-workers/image-optimizer.spec.ts`, `tests/e2e/app-router-prod/image-middleware.spec.ts`.
- Deliberate divergence: a pass-through source over 1 MB is read once to enforce the limit, then fetched again to stream. Next holds the whole body, up to 50 MB (`image-optimizer.ts:893-912`); a Worker isolate has 128 MB of memory.

### #4176: fix(image): honor configured optimizers in Node production (@MumuTW)

- Decision: `adapted`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- What it does: `vinext start` uses the configured image optimizer instead of always passing images through. Tests: `tests/node-image-optimizer-production.test.ts`, `tests/e2e/og-image.spec.ts`.

### #4914: fix(image): port Next.js's next/legacy/image component (@james-elicx)

- Decision: `adapted`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- What it does: `next/legacy/image` is a port of Next's legacy component (layout modes, lazy loading). Tests: `tests/legacy-image-layout.test.ts`, `tests/e2e/pages-router-prod/legacy-image-lazy.spec.ts`.

### #5093, fixes #3207: fix(metadata): resolve each parallel route's metadata on its own branch with experimental.parallelRouteMetadata (@james-elicx)

- Decision: `adapted`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- What it does: With `experimental.parallelRouteMetadata`, each slot's metadata resolves on its own branch, as Next 16.4.6 does. Test: `tests/app-parallel-route-metadata.test.ts`.

### #5104: fix(app-router): deliver a named-only route's metadata errors after a client navigation (@james-elicx)

- Decision: `adapted`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- What it does: A metadata error thrown by a route reached only through a named slot reaches the error boundary after a client navigation. Test: `tests/e2e/app-router/named-slot-metadata.spec.ts`.

### #5073: fix(pages-router): render styled-jsx styles during SSR (@james-elicx)

- Decision: `adapted`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- What it does: styled-jsx styles are collected in Pages SSR, the dev 404 included. Test: `tests/pages-styled-jsx-ssr.test.ts`.

### #4845: fix(routing): keep inferred locales out of App Router rewrite matches (@XSY-28)

- Decision: `tests-only`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- Why: The round commit lists it as tests only ("tests for #4845, #5136, #5085"): the branch's routing already gave the behaviour, and only the PR's tests came over.

### #5136: fix(server-actions): answer 200 for every fetch action redirect (@alcora-dev)

- Decision: `tests-only`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- Why: c2e10bc0e already answers 200 for fetch-action redirects; the PR's test came over. Test: `tests/e2e/app-router/server-actions.spec.ts`.

### #5085: fix(dynamic): hint next/dynamic chunks with rel=preload as=script like Next.js (@james-elicx)

- Decision: `tests-only`.
- Commit: 98bcc737c (round-2 commit; the PR's author is a co-author).
- Why: Tests only per the round commit; the branch already gave the behaviour. Tests: `tests/app-router-production-server.test.ts`, `tests/e2e/cloudflare-workers/dynamic-preload.spec.ts`.

### #4678: perf(cache): store a path's own shell under its page key (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: A path's own prefetch shell is stored under its page key, so a page read also finds its shell. Test: `tests/ppr-fallback-shell.test.ts`.

### #4683: perf(cache): read an RSC navigation's own shell in its page read (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: An RSC navigation reads its own shell in the same read as the page entry. Test: `tests/app-page-cache.test.ts`.

### #4685: perf(cloudflare): read a path's own shell in the Response Store gateway's page read (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: The Response Store gateway does the same in one read. App keys are now `app:v3`.

### #3458: fix(workers-response-store): back off failing regenerations (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: A failed regeneration keeps the previous entry, as Next's `retainPreviousCacheEntry` does (`retainFailedRegeneration` in the Response Store), instead of retrying on every request. Test: `tests/app-page-cache.test.ts`.

### #4138: fix(app-router): reuse the loading boundary an optimistic loading shell commits (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: The full payload reuses the loading boundary the optimistic shell committed instead of remounting it. Tests: `tests/app-optimistic-routing.test.ts`, `tests/app-page-route-wiring.test.ts`.

### #4203: fix(app-router): commit the loading shell prefetched for the target URL (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: A navigation commits the loading shell prefetched for its own target URL. Tests: `tests/app-optimistic-routing.test.ts`, `tests/app-page-route-wiring.test.ts`, `tests/app-render-dependency.test.ts`.

### #4204: fix(app-router): mirror the loading shell's boundaries for client pages (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: The optimistic shell mirrors the route's boundaries when the page is a client component. Tests: `tests/app-optimistic-routing.test.ts`, `tests/app-page-route-wiring.test.ts`, `tests/app-render-dependency.test.ts`.

### #4205: fix(app-router): mirror the route's loading boundary around its layout's slots (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: The loading boundary wraps the layout's slots as in the full render. Tests: `tests/app-optimistic-routing.test.ts`, `tests/app-page-route-wiring.test.ts`, `tests/app-render-dependency.test.ts`.

### #4666: feat(app-router): prefetch static shells for hrefs with a query string (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: An href with a query string prefetches the route's static shell, merged with the vary-params data (`shims/internal/app-static-shell-vary-params.ts`). Test: `tests/app-prefetch-shell-merge.test.ts`.

### #5078: fix(pages): key the App Router prefetch marker by the `as` path (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: The Pages router keys the "this is an App route" marker by the `as` path. Tests: `tests/pages-router-app-prefetch-detection.test.ts`, `tests/e2e/app-router-prod/pages-prefetch-as-app-route.spec.ts`.

### #5079: fix(pages): flag prefetched Pages routes the client router filter matches (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: A prefetched path the client router filter matches is flagged for a hard navigation, as Next's router does. Test: `tests/pages-router-app-prefetch-detection.test.ts`.

### #5080: fix(pages): add static redirect sources to the client router filter (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author). cc3d726e1 also honours `clientRouterFilter: false`.
- What it does: Static redirect sources enter the client router filter. Test: `tests/pages-router-app-prefetch-detection.test.ts`.

### #4271: fix(app-router): keep prefetches when a Server Action only refreshes dynamic data (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: `router.refresh()` from an action invalidates only the BFCache, keeping prefetched shells. Test: `tests/e2e/app-router-bfcache/segment-cache-refresh.spec.ts`.

### #2456: fix(app-router): reuse shared loading state for searched routes (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: A route with a search string falls back to the prefetched empty-search loading state. Test: `tests/e2e/app-router-prefetch-searchparams/search-params-shared-loading-state.spec.ts`.

### #2857: fix(app-router): schedule cache component link prefetches (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author); the queue's order by intent and phase is in cc3d726e1.
- What it does: Link prefetches go through a scheduler with priorities, like Next's segment-cache scheduler. Test: `tests/e2e/app-router-bfcache/prefetch-scheduling.spec.ts`.

### #2852: fix(app-router): recover mismatched prefetch rewrites (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: Middleware matcher conditions see the inbound flight headers, so a prefetch whose rewrite differs from the navigation is recovered. Test: `tests/e2e/app-router/nextjs-compat/mismatching-prefetch.browser.spec.ts`.

### #4459, fixes #3140: fix(app-router): honor experimental.sri on App Router bootstrap scripts (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: `experimental.sri` adds integrity hashes to App Router bootstrap scripts and preloads. Test: `tests/app-sri-production.test.ts`.

### #4133: fix(nitro): only copy server externals the server loads (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author); review fixes in cc3d726e1.
- What it does: Nitro output copies only the externals the server bundle traces. Tests: `tests/nitro-required-externals.test.ts`, `tests/nitro-setup.test.ts`.

### #3419: fix(app-router): keep shared server/client CSS in cascade order (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 (round-3 commit; the PR's author is a co-author).
- What it does: CSS shared by server and client components keeps its cascade order on navigation. Tests: `tests/e2e/app-router/nextjs-compat/dynamic-css.browser.spec.ts:259,278,414` ("Adapted from cloudflare/vinext#3419").

### #4998: fix(app-router): start a slot's selected layout segments at its (**SLOT**) segment (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 and 98566be75 (round commits; the PR's author is a co-author).
- What it does: A slot's selected layout segments start at `(__SLOT__)`; 98566be75 orders children before nested slots and gives intercepted branches per-layout segment providers. Test: `tests/app-page-element-builder.test.ts`.

### #5001, fixes #4975: fix(fonts): link App Router server font CSS instead of serializing it into RSC payloads (@alcora-dev)

- Decision: `adapted`.
- Commit: 9c08fa3d8, 98566be75 and cc3d726e1 (round commits; the PR's author is a co-author).
- What it does: Server font CSS is emitted as CSS modules and linked, not sent as RSC text. Tests: `tests/font-css.test.ts`, `tests/app-router-font-payload-size.test.ts`, `tests/app-router-font-google-prod.test.ts`.
- Follow-up (98566be75): `localFont` class ids hash the module, binding, options and fallback, so RSC and client agree. Next derives one class per call (`next-font.ts:44-52`); its ids are opaque, not a public contract.

### #2859: fix(app-router): prefetch dynamic content on hover (@james-elicx)

- Decision: `adapted`.
- Commit: 9c08fa3d8 and 98566be75 (round commits; the PR's author is a co-author).
- What it does: Hover fetches the dynamic content against the static shell already prefetched. Test: `tests/e2e/app-router-bfcache/dynamic-on-hover.spec.ts`.

### #2861: fix(app-router): vary segment prefetches by accessed params (@james-elicx)

- Decision: `superseded`.
- Fixed instead by: the vary-params stack: d5e113e26, c28330909, the merged cache-components vary-params branches (e1e5d6060), and 9c08fa3d8 (#4666, `shims/internal/app-static-shell-vary-params.ts`).

### #4218: fix(init): preserve pnpm declarations after build-approval failures (@MumuTW)

- Decision: `superseded`.
- Fixed instead by: 5fb59c828 (#3198), which writes the blocked build entries into package.json.

### #1833: fix(build): inline new URL(asset, import.meta.url) blob imports for edge (#1824) (@james-elicx)

- Decision: `superseded`.
- Fixed instead by: c0f645ee4 (#3420, server URL assets).

### #5156: fix(metadata): report image routes missing a default export (@yunshu0909)

- Decision: `superseded`.
- Fixed instead by: c2e10bc0e (#5144, metadata route parity).

### #2464: fix(app-router): align dynamic-on-hover prefetches (@james-elicx)

- Decision: `not-taken`.
- Why: +345/-29 over 8 files, two parts. (1) Dynamic-on-hover behind a loading-shell prefetch: the client half was already on the branch (`shims/link.tsx:1630`, full-after-shell), and the branch prefetches dynamic content on hover against the static shell (#2859, 9c08fa3d8/98566be75; `tests/e2e/app-router-bfcache/dynamic-on-hover.spec.ts`). (2) Omitting static layouts from hover payloads: that is per-segment dedupe, which belongs to the segment cache work (#1335, in progress).

### #2475: fix(app-router): support segment-cache runtime prefetch layout shells (@james-elicx)

- Decision: `not-taken`.
- Why: +2147/-123 over 43 files; triage found it does not apply and would need re-implementing. Layout sharing across prefetches is the segment cache's per-segment dedupe, in progress (#1335: S1a request-key codec in 98566be75, S1b wire ids in cc3d726e1). Its optimistic-template layout retention targets code that has since moved.

### #4675: perf(cache-components): reuse a request's shell reads instead of reading shells again (@james-elicx)

- Decision: `adapted`.
- Commit: ca54776cc (round-4 commit; the PR's author is a co-author). Not named in the commit message; the code is on HEAD.
- What it does: A request keeps its own-shell read (`AppPagePprOwnShellRead`, `server/app-page-dispatch.ts:485`, set at :2114) and passes it to shell production (`scheduleShellProduction(..., read?)`, `server/app-page-ppr-runtime.ts:202`), so a dynamic render after a missing or expired own shell schedules production with the known read instead of reading again.
- Left out: after `generateStaticParams`, a missing shell is still read again, so a shell another request stored meanwhile is served (`tests/app-page-dispatch.test.ts`, "reads a missing shell again after asking generateStaticParams"). The PR drops that re-read and accepts the cross-isolate race; the branch keeps the read.

### #4278, fixes #4233: Fix navigation from global-not-found to app routes (@kanchingyg)

- Decision: `superseded`.
- Fixed instead by: b84229de1. The global-not-found payload has its own root-boundary id, and `classifyRootBoundaryTransition` (`server/navigation-planner.ts:1089-1100`) hard-navigates on any root change, as Next 4007b6bce does. Test: `tests/navigation-planner.test.ts:793` ("hard-navigates when %s the global-not-found document").

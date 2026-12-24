# vinext

## 1.5.0

### Features

- **App Router:** support experimental.sri integrity on framework scripts (#5383)
- **Typegen:** generate typed links for the typedRoutes config option (#5365)
- **App Router:** support the prefetch route segment config (#5329)
- **Config:** flag Next.js adapterPath / NEXT_ADAPTER_PATH as unsupported (#5314)

### Bug Fixes

#### App Router

- carry a dynamically rendered route's head in its loading-shell prefetch (#5484)
- don't store an ISR render whose Server Component failed after the shell (#5349)
- route a dynamicParams = false miss on to the next matching route (#5470)
- show browser console errors in the dev overlay as Console Error (#5356)
- replay a Back/Forward traversal missed before hydration (#5360)
- reject instant and ensureStatic in a "use client" segment, not only prefetch (#5452)
- keep side-effect-only client modules out of route groups (#5464)
- name route segment config errors by project-relative path (#5446)
- keep a rewritten Route Handler's own Cache-Control (#5374)
- use Next.js' Fragment-ref scroll handler after navigation (#5358)
- link streamed stylesheets in the head when a reference is read just after the shell (#5378)
- class a document dynamic when its render turns dynamic after the shell (#5375)
- treat root scroll-padding-top as the viewport top when autoscrolling (#5344)
- resolve react-dom/server to React's Fizz renderer in route handlers and Server Components (#5312)
- port Next.js's experimental.useCache and instant route segment config checks (#5336)
- reject route segment config that cacheComponents replaces (#5325)
- serve public files reached by rewrites in vite dev and preview (#5289)
- link the root layout's CSS ahead of client component CSS (#5052)
- hold a boundary's reveal, not the shell, for page CSS below an async layout (#4739)
- stop predicting an optimistic route after a rewrite answers it with another route (#4736)
- store static cacheComponents pages without a cacheLife (#5181)
- follow a caught redirect() once, so a newer navigation is not cancelled (#5190)
- keep the request query on config redirects for RSC navigations (#5188)

#### Build

- report failed prerenders with Next.js's build log lines (#5455)
- find the App handler in the Worker manifest when the build runs outside the project root (#5278)
- ship outputFileTracingIncludes and drop outputFileTracingExcludes in Nitro and standalone output (#5134)

#### Cache

- regenerate stale entries first when an enclosing cache will store them (#5346)
- join concurrent "use cache: private" calls within a request (#5351)
- deduplicate background revalidation of stale use cache entries (#5366)
- plain "use cache" now stays in isolate memory, not the data cache adapter (#5165)

#### Image

- revalidate optimized public-file images and answer their ETag with 304 (#5494)
- serve a Pages Router /_next/image source an API route or page sends (#5481)
- serve an App Router /_next/image source a Route Handler or page sends (#5474)
- forward passthrough props for remote images with width and height (#5444)
- use legacy width rules for next/legacy/image main img srcset (#5300)
- add the deployment ID to unoptimized local image sources (#5298)
- render the noscript fallback for lazy and blurred next/legacy/image (#5294)

#### Metadata

- report undecodable metadata images with Turbopack's "Processing image failed" issue (#5450)
- send streamed body metadata as elements so the HTML holds each tag once (#5459)
- pass slot, intercept and not-found file images to generateMetadata's parent (#5035)
- resolve the branch's image files before any generateMetadata runs (#5033)
- place a slot not-found's file images by its folders on disk (#5032)

#### Pages

- fail the build and requests for a getStaticPaths export that isn't a function (#5489)
- fail the build for a non-dynamic getStaticProps page with getStaticPaths with next build's error (#5490)
- reject getStaticPaths without getStaticProps like Next.js (#5467)
- render styled-jsx styles in Pages Router SSR output (#5309)
- serve prerendered Pages routes from build output on the Node server (#4713)

#### Pages Router

- keep the getServerSideProps status on _next/data responses (#5343)
- convert CommonJS dependencies in dev SSR (#5291)
- render dev SSR with the app's React when installs hold several copies (#5290)
- pass the default App to _document enhanceApp without a custom _app (#5285)
- serve TRACE requests on the Pages production server (#5122)

#### Prerender

- store a page without segment config whose render ends in notFound() with its status (#5486)
- prerender generated metadata routes without "use cache" (#5359)
- don't run middleware for the build's own page renders (#5246)

#### Server Actions

- answer unknown 42-character Server Action ids with 409 (#5449)
- return 400/409 for unrecognized Server Actions (#5368)
- answer 200 for every fetch action redirect (#5136)

#### Use Cache

- share one fill between concurrent requests for every public cache kind (#5362)
- persist "use cache: private" entries in dev, scoped by cookies and headers (#5304)
- replay a hit's lifetime from the stored value when the handler drops cacheControl (#5328)
- exclude short-stale entries from Cache Components prerenders (#5307)

#### Misc

- **Fonts:** link App Router server font CSS instead of serializing it into RSC payloads (#5001)
- **Navigation:** throw redirect errors with the message NEXT_REDIRECT (#5501)
- **After:** reject request APIs in a page render's after() work, as Next.js does (#5488)
- **Next Cache:** export navigation() and prefetch() (#5458)
- **Compiler:** apply the compiler.relay graphql tag transform (#5451)
- **CSS:** load PostCSS configs that require local CommonJS .js files under type: module (#5445)
- **Init:** build legacy Cloudflare Pages Router Workers to dist/server (#5388)
- **Config:** warn about unrecognized next.config keys like Next.js (#5456)
- **Init:** keep package manager colors while piping install output (#5352)
- **Prod Server:** give an entry rebuilt to the same output path a fresh module graph (#5173)
- **Nitro:** keep default resolver extensions for Nitro's server bundle (#5364)
- **Dev:** finish route type generation before the dev server closes (#5363)
- **Next Headers:** make headers() a live view of the incoming request (#5357)
- **Link:** scope Link prefetch setup cancellation to its destination and cache invalidation (#5342)
- **Cjs:** give default imports of __esModule CommonJS packages exports.default in builds (#5316)
- **Cloudflare:** keep vinext's App Router output out of auxiliary Workers (#5274)
- **Client Reference Dedup:** keep unexported package internals on their original path (#5315)
- **Shims:** mark next/* entries as __esModule for CommonJS default imports (#5287)
- **Images:** match remotePatterns globs like Next.js's picomatch (#5293)
- **Fonts:** read next/font imports and loader calls from the AST (#5303)
- **Fetch Cache:** stop sending force-cache to workerd's fetch for segment fetchCache modes (#5271)
- **Cloudflare:** read a custom Worker build.manifest path in warm-cache deploys and prerender (#5273)
- **Routing:** return a plain-text 404 for subresource requests to unmatched paths (#5135)
- **Optimize Imports:** analyze TypeScript barrels in optimizePackageImports (#5129)

### Performance

- **Optimize Imports:** share in-flight barrel walks across concurrent transforms (#5204)
- **Client:** build the client rewrite request context once per href, not per rule (#5211)

## 1.4.9

### Bug Fixes

- **Build:** keep per-build server values in one fixed-name module (#5141)
- **Cloudflare:** emit the Worker Vite manifest needed by warm-cache deploys (#5148)
- **Dev:** don't serve the build output directories from the dev server (#5098)
- **Routing:** canonicalize percent-encoded unreserved pathname characters at the request boundary (#5096)

### Contributors

- @james-elicx

## 1.4.8

### Bug Fixes

#### App Router

- return 405 for TRACE to route handlers (#5099)
- cancel the unsent GET body of an auto-implemented HEAD (#5095)
- skip mounted layouts on paths the Workers Cache manifest never stores (#5047)
- register client references under Rolldown strictExecutionOrder (#5016)
- keep an intercepting route's force-dynamic off direct loads of its owner (#4961)
- pass navigation transitionTypes to view transitions and keep React exports beside ViewTransition in dev (#4962)
- render an ancestor slot's mirrored page when the slot has only nested pages (#4893)
- accept slot pages that fill a nested slot at the same URL (#4892)
- handle the metadata parent a source never reads (#4906)
- give a static render's shell error the status of the HTTP error that wins (#4896)
- set a static render's status from HTTP errors Suspense caught (#4895)

#### Build

- warn when a TypeScript project uses TypeScript older than 5.1 (#5066)
- fail the build when a page and a public file share a path (#5063)
- keep hashbangs and directives ahead of the CommonJS conversion's prepended code (#4903)
- fail the prerender on unhandled rejections in render workers (#4981)
- drop require() calls in unreachable NEXT_RUNTIME branches (#4908)
- log unhandled errors during prerender like Next.js's export worker (#4907)

#### Cloudflare

- expire a Response Store data entry a newer build can't replay (#5003)
- send Workers Cache MISS bodies from the cached entrypoint without reading them in JS (#4995)
- send cached response bodies without reading them in JS (#4976)

#### Metadata

- warn about viewport fields and deprecated apple-touch fields in metadata like Next.js (#5070)
- leave an unmatched parallel slot's layout out of the head (#5039)
- create openGraph when a page's only social image route generates no images (#5036)
- run every loader-tree item's file image generators, one item at a time (#5049)
- let a parallel slot's explicit social images keep its file images out (#5037)
- keep the last parallel slot's icon files and only the app directory's favicon and manifest (#5038)
- correct comments on favicon.ico with an ico page extension (#5034)
- let a later parallel slot's file images replace an earlier slot's (#5028)
- pass file-based opengraph and twitter images to generateMetadata's parent (#5031)
- render og:image:secure_url and twitter:image:secure_url in Next.js tag order (#5029)
- pick twitter.card per segment, before the openGraph image auto-fill (#5030)
- find dynamic metadata files by the configured pageExtensions (#5026)
- reject metadata routes below a percent-encoded catch-all segment (#5025)
- resolve openGraph and twitter images per segment against its metadataBase (#5023)
- skip edge metadata routes in warm and prerender discovery, and reject ones with generators (#5021)
- reject metadata routes below a catch-all segment (#5024)
- render the title of alternate link descriptors (#5019)
- resolve a URL-object alternates.canonical against the route pathname (#5018)
- run generateSitemaps and generateImageMetadata below a dynamic segment during discovery (#5010)
- resolve metadataBase-relative URLs per segment (#5006)
- render formatDetection date and url keys (#4957)
- match static-segment metadata routes before dynamic siblings (#4967)
- render pagination, abstract, classification, archives, assets, bookmarks, facebook and pinterest (#4964)

#### Pages

- keep the request query out of **NEXT_DATA**.\_\_vinext.routeUrl (#4969)
- resume routing past a fallback: false page in hybrid apps (#4980)
- resume routing past a fallback: false page that rejects the path (#4945)

#### Misc

- **Config:** test duplicate query has/missing values on the first value (#5094)
- **Script:** fail when nextScriptWorkers is on and Partytown isn't installed (#5064)
- **Middleware:** report a missing proxy export in next build's Turbopack wording (#5057)
- **Resolve:** resolve bare imports against jsconfig.json baseUrl (#4900)
- **Env:** reload changed .env values when vite dev restarts (#5041)
- **Server:** serve public files whose names hold a literal percent escape (#5045)
- **Optimize Imports:** pick the barrel entry in the package's exports key order (#4851)
- **Prerender:** fail the build for function, symbol and bigint generateStaticParams values (#5020)
- **AssetPrefix:** keep public/ file URLs in CSS out of \_next/static (#4966)
- **Cache:** keep responses private when a final-response veto is recorded while the body streams (#4960)
- **Fonts:** ignore comments when scanning next/font options objects (#4958)
- keep a route's redirect status over middleware's status (#4963)
- **Config:** retry a CommonJS config whose require() is inside an expression (#4959)
- **Root Params:** fail generateStaticParams that reads a root param no parent provided (#4965)
- **Tracing:** emit instrumentation lifecycle spans like Next.js 16.4 (#4913)
- **Shims:** give next/\* shims the default export of Next's CommonJS entries (#4902)
- **Resolve:** try every tsconfig paths target in order and skip .d.ts targets (#4899)
- **Routing:** skip TypeScript declaration files during page discovery (#4898)
- **Prerender:** accept undefined optional catch-all params in static path discovery (#4891)
- **Tracing:** stop a fully buffered response from keeping its request alive on workerd (#4944)
- **Fetch Cache:** release a request's deduped fetch responses when its response closes (#4941)

### Contributors

- @james-elicx

## 1.4.7

### Bug Fixes

#### App Router

- reuse a slot intercept's payload when the modal opens again (#4920)
- keep a navigation's mounted layouts through shared dispatches (#4862)
- check dynamicParams = false set only on a parent layout again (#4890)
- enforce dynamicParams = false only where Next.js prerenders the route (#4881)
- check an interception's params against its own dynamicParams and generators (#4868)
- render a slot's default afresh when its layout's params change (#4867)
- settle server actions with their outcome when the response hard-navigates (#4837)
- match Next.js for kept interception sources, shared slots, modal params and caught error shells (#4856)
- render the target directly for an unusable interception context (#4803)
- render the target directly when a rewrite serves an intercepting source as a page without the intercept (#4802)
- head an intercepted render by the metadata files of the intercepting page's own path (#4801)
- keep a layout's parallel slots in the document of a page's notFound(), forbidden() and unauthorized() (#4800)
- intercept from an unmatched URL's not-found page only where /\_not-found matches the source (#4799)
- return softly to an intercepted entry whose committed tree the client still holds (#4798)
- keep the layouts a refresh renders for an intercepted route (#4797)
- render the whole intercepting route from a sibling page without the slot (#4796)
- keep flight headers through a middleware request-header override (#4816)
- learn optimistic route shells from the route the server matched (#4734)
- render collections built from their children whole in SSR (#4794)
- authorize a slot intercept by the target when it renders the target's layouts (#4782)
- render only the intercepting tree beneath a slot intercept (#4650)
- keep the elements an intercepted payload retains (#4649)
- keep request context when the client cancels a document (#4790)
- name the page head by a request-scoped id in head component props (#4786)
- skip the refetch of a rewritten page's own route on refresh (#4760)
- don't learn optimistic route shells from rewritten URLs (#4720)
- answer 404 for params a static export doesn't list (#4708)
- link a page's client component CSS in the shell under loading.js (#4707)

#### Build

- resolve the package root's real path for dynamic package subpath imports (#4878)
- guard every output directory that vinext or Vite empties (#4778)
- write the build output under Vite's build.outDir (#4774)
- ship the client assets module once when ssr is nested in the rsc output (#4775)
- keep server output ESM under a CommonJS package scope (#4738)

#### Fonts

- respect preload: false in next/font/local (#4811)
- scope Pages Router next/font rules and preloads to the requested page (#4833)
- carry route font rules in the App Router navigation payload (#4832)
- scope App Router next/font rules and preloads to the requested route (#4830)

#### Image

- constrain legacy intrinsic images to their container (#4882)
- set data-nimg on images with a custom loader or a remote src (#4843)
- render color: transparent until an image fails to load (#4844)
- warn in dev when fill images are missing sizes (#4829)
- give fill images a w-descriptor srcSet like Next.js (#4827)
- leave fill object-fit to the caller instead of inlining cover (#4791)
- serve data: and blob: sources unoptimized and eager (#4725)

#### Misc

- **Dev:** leave duplicate dev server detection to Vite 8.4 (#4918)
- **Dev:** support Vite 8.4 per-environment file access (#4889)
- **Router:** announce client navigations to screen readers (#4848)
- resolve the Windows project root with the native realpath like Vite (#4877)
- **Script:** keep beforeInteractive script bodies out of the head HTML (#4636)
- **Link:** prefetch App Router hrefs only a middleware or proxy rewrite resolves (#4808)
- **Dynamic:** commit preloaded ssr: false components with the navigation (#4831)
- **Cloudflare:** warm file-based metadata routes (#4788)
- **Init:** install a @cloudflare/vite-plugin version that cf accepts (#4776)
- **Pages Router:** give useRouter() the new route on the first render after a client navigation (#4749)
- **Use Cache:** key File arguments by name and MIME type (#4737)
- **Prerender:** render the 404 page without matching a top-level dynamic route (#4709)
- **Cloudflare:** skip warming paths a next.config redirect or external rewrite answers (#4706)

### Performance

- **App Router:** cache dynamicParams = false routes whose generators give every param (#4887)
- **App Router:** run fewer generators for dynamicParams = false routes vinext can't cache (#4886)

### Contributors

- @edmundhung
- @fengmk2
- @james-elicx
- @shuaiyafei
- @shulaoda

## 1.4.6

### Bug Fixes

#### App Router

- let a navigation commit over an older server action's refresh render (#4721)
- check client reference chunk links in constant time (#4699)
- return route handler WebSocket upgrade responses unchanged (#4682)

#### Misc

- **Cloudflare:** skip warming routes that middleware or proxy answers itself (#4703)
- **Build:** return a sourcemap for the action owner manifest import rewrite (#4679)
- **Pages Router:** stop the hydration query update from reloading the current URL (#4693)
- **Prerender:** assign the owned prod server outside a closure (#4695)
- **Prerender:** run the prerender server in a forked process (#4687)

### Performance

- let the Response Store drop duplicate fills of a data cache miss (#4642)

### Contributors

- @james-elicx

## 1.4.5

### Bug Fixes

#### App Router

- prefetch loading shells for search-param hrefs without Cache Components (#4660)
- enforce dynamicParams = false for route handlers (#4125)
- render dynamicParams misses as a routing-level not-found (#4122)
- let the latest navigation commit over a superseded one's render (#4633)

#### Pages Router

- render /500 as HTML for a \_next/data request (#4629)
- answer a direct /500 request with 500 (#4626)
- answer a direct /404 request with 404 in dev (#4612)

#### Misc

- align Server Function proxy transforms with @vitejs/plugin-rsc (#4630)
- **Styled Jsx:** load Next's prebundled styled-jsx in the dev client (#4621)
- **Use Cache:** compile .mts cache modules like other source files (#4627)
- keep the App Router navigation runtime out of Pages Router bundles (#4617)
- **Cloudflare:** stop dev answering 500 for paths that parse as an invalid host (#4616)
- **Pages:** drop the default viewport when next/head sets one (#4614)
- **Dev:** scan pages/ for client and ssr deps when app/ also exists (#4613)
- **Head:** ignore next/head in the App Router like Next.js (#4610)
- **Server:** shut down the production server gracefully on SIGTERM and SIGINT (#4611)
- **Deploy:** detect Wrangler only in the project's node_modules (#4607)
- **Prerender:** fail the build on getStaticPaths paths with dot segments (#4608)
- tag isolate-shared promises with the request that creates them (#4567)
- **Init:** stop adding nodejs_compat now that compat dates enable it (#4580)
- **Nitro:** wait for server dep optimization before Nitro dev imports entries (#4577)

### Performance

- **App Router:** run a dynamicParams = false route's generators only on a cache miss (#4634)

### Contributors

- @james-elicx

## 1.4.4

### Bug Fixes

#### App Router

- drop framing headers from route handler responses like Next.js (#4547)
- hard-navigate when a payload renders another root layout (#4559)
- keep the page mounted on same-pathname navigations after a loading-shell prefetch (#4535)

#### Misc

- **Dev:** remove internal request headers from rawHeaders before Pages routing (#4562)
- **Pages Router:** keep middleware cookies on edge API responses in dev (#4550)
- resolve a symlinked project root like Vite and Next.js (#4553)
- **Pages Router:** drop x-middleware-set-cookie from edge API responses (#4545)
- **Cache:** reject root params read inside unstable_cache (#4546)

### Contributors

- @james-elicx

## 1.4.3

### Bug Fixes

#### App Router

- skip the dev replay of HTML render errors after a root-level catch (#4473)
- resolve next.config header collisions with Route Handler headers like Next.js (#4528)
- apply next.config headers to redirects returned by application code (#4447)
- render hybrid Pages without the basePath in req.url and asPath (#4524)
- stop rendering uncached prefetch shells of static routes (#4501)
- don't preinitialize the chunk that starts hydration (#4507)

#### Middleware

- run middleware for slash-ending matchers under trailingSlash (#4531)
- test the matcher on the as-requested pathname like Next.js (#4446)
- drop message framing headers from middleware responses like Next.js (#4442)

#### Misc

- **Pages:** serve only public files and build output from the client directory on vinext start (#4526)
- **Dev:** run middleware for file-looking Pages paths that match no route (#4527)
- **Image:** serve App Router Worker images without an optimizer (#4510)
- **Image:** serve formats Next.js does not optimize as-is (#4509)
- **Pages API:** end nullish res.send() without a body and send scalars as JSON (#4367)
- **Server:** serve public .html files only at their own pathname on vinext start (#4436)
- keep a route segment that repeats the basePath in client refreshes and Worker data requests (#4499)
- **Nitro:** run middleware against the server's own origin on Nitro's Node server (#4433)
- **Rewrites:** forward headers named in Connection to external rewrite targets like Next.js (#4444)
- **Init:** accept --warm-cache with every Cloudflare cache (#4522)
- **Metadata:** store dynamic-segment metadata routes only when Next.js does (#4452)
- **Metadata:** serve rewritten metadata routes like their decoded destination (#4450)
- **Nitro:** 404 absolute-form request targets on Nitro's Node server (#4458)
- **Init:** show the old and new versions of dependencies init upgrades (#4513)

### Contributors

- @james-elicx

## 1.4.2

### Bug Fixes

#### App Router

- take a same-route interception's config from its own loader tree (#4500)
- take an interception's segment config from its own loader tree (#4493)
- render the dynamic sibling for an encoded request-time page (#4430)
- match encoded paths like Next.js after rewrites, for metadata routes and the image endpoint (#4420)
- send next.config headers with /\_next/image responses (#4454)
- keep a route's slot params above a staged response stage (#4492)
- send Next.js's Cache-Control on every Server Action response (#4428)
- never cache early and intercepted page responses (#4427)
- rebind an optimistic shell's layout-less level keys (#4490)
- send an intercepted response's params to useParams() (#4489)
- catch errors in a named slot's nested error boundaries (#4488)
- don't render a learned shell over a retained BFCache entry (#4487)
- keep a BFCache list for a named slot's page level (#4486)
- keep BFCache segment lists under layouts with named slots (#4485)
- render a restored history entry with its own URL (#4484)
- key optimistic route shells by their target params (#4482)
- render a sibling intercept's own route from deeper sources (#4481)
- keep Next's BFCache segment lists for sibling intercepts (#4477)

#### Misc

- **Build:** apply the pinned cssTarget only when the app does not set one (#4415)
- **Config:** keep RegExp lookbehinds out of client chunks (#4495)
- **Nitro:** keep asset fetches on the file the caller named (#4438)
- **Pages Router:** 404 \_next/data requests whose .json strip leaves a dot segment (#4439)
- **Pages Router:** restore a stripped basePath when a route's first segment repeats it (#4434)
- **Image:** round the quality prop to a configured images.qualities like Next.js (#4449)
- **Cloudflare:** keep middleware and headers() Cache-Control on Worker-served public files (#4457)
- **Image:** enforce images.localPatterns on the image endpoint like Next.js (#4455)
- **Init:** warn when worker/index.\* does not import vinext's fetch handler (#4479)

### Contributors

- @haruki860
- @james-elicx

## 1.4.1

### Bug Fixes

#### App Router

- reject route handler request reads inside unstable_cache() like Next.js (#4456)
- report SSR-only shell errors in the dev overlay and answer error boundary documents with 500 (#4466)
- accept \_rsc values only for the headers they were computed from (#4448)
- answer shell errors with the error document, and add VINEXT_QUIET (#4411)
- keep a reused template seed under its destination identity (#4392)
- apply afterFiles rewrites to a dynamic interception source (#4432)
- keep a BFCache Activity list at layout-less segment levels (#4401)
- keep redirect() targets whose pathname starts with // on the app origin (#4424)
- 404 .rsc requests whose suffix strip leaves a dot segment (#4417)
- decide RSC cacheability after a disconnected client's render finishes (#4419)

#### Cache

- stop stripping .rsc from route handler cache identities (#4472)
- key Response Store route handlers and metadata routes by path like Next.js (#4445)
- support custom cacheLife profiles from next.config (#4398)
- return unstable_cache and "use cache" misses without waiting for the write (#4465)
- keep the unstable_cache result when the data cache write fails (#3742)
- resolve cacheLife like Next.js across repeated calls and nested caches (#4399)

#### Misc

- **Link:** settle useLinkStatus for links hidden in a BFCache Activity (#4476)
- **Rewrites:** send the inbound Host as X-Forwarded-Host on external rewrites (#4443)
- **Server:** drop request-line URL fragments like Next.js (#4451)
- **Middleware:** copy middleware response headers onto the downstream request (#4441)
- **Rewrites:** keep has captures inside a rewrite destination path like Next.js (#4440)
- **Pages:** keep class field keys from retaining data-export-only helpers in client builds (#4435)
- **Headers:** keep a request's draft mode after its headers context is cleared (#4437)
- **Prerender:** skip a generateStaticParams path whose dynamic render throws a special error (#4386)
- **Prerender:** record the revalidate getStaticProps returned for Pages routes (#4388)
- **Dev:** run the dev origin check before vinext's pre-middlewares (#4425)
- **Pages:** send the default Cache-Control for getInitialProps renders (#4422)
- **Prod Server:** serve public files with Next.js's revalidating Cache-Control (#4421)
- **Server:** apply trailing-slash redirects to /api routes like Next.js (#4418)

### Contributors

- @ash1day
- @Godsenal
- @james-elicx

## 1.4.0

Read the [Vinext 1.4 release post](https://vinext.dev/blog/vinext-1-4) for the highlights.

### Features

#### Cloudflare

- share one Response Store App Router entry across hosts (#3897)
- store the page's document when an RSC request misses its Response Store entry (#4331)
- add --vite-config to deploy (#4215)

#### Misc

- **Init:** add --ignore-wrangler-config for Cloudflare init (#4216)
- **App Router:** store the page's document when an RSC request misses its entry (#4321)
- **App Router:** regenerate the document when a stale RSC request regenerates its page (#4319)

### Bug Fixes

#### App Router

- assign a router history write's traversal index as it lands (#4376)
- write router history through the live History API methods (#4354)
- match Next.js's openGraph and twitter title templates (#4349)
- keep static prefetches when a Server Action calls refresh() (#4281)
- prefetch visible links again only after router.refresh() finishes (#4280)
- keep a refreshed parallel slot's identity, so a refresh doesn't remount it (#4279)
- fulfill a full prefetch from a recent navigation's visited response (#4298)
- advertise staleTimes.static on unclaimed cache hits under cached navigations (#4300)
- retain a layout's children above their own BFCache boundaries (#4326)
- run Server Actions with their page's implicit tags (#4290)
- match Next.js's title template rule (#4346)
- scope copied history tree ids to their document (#4347)
- keep another root layout's not-found out of matched routes (#4324)
- store a page's resolved client stale time, not the pending marker (#4343)
- log server render errors in production (#4320)

#### Cache

- skip data cache reads during on-demand revalidation (#4292)
- date "use cache" entries from when their generation started, like Next.js (#4348)
- make unstable_noStore() a no-op under Cache Components (#4293)
- run a "use cache" function inside the render that serializes its result (#4297)

#### Dev

- measure App Router compile time on the wall clock under workerd (#4383)
- pre-bundle next/image shim deps for the Pages Cloudflare Worker (#4380)
- resolve vinext's shim paths through Vite so dev loads one instance (#4310)

#### Misc

- **Config:** match exact tsconfig paths keys only against the exact specifier (#4381)
- **Pages:** apply next.config headers to res before Node API handlers run (#4382)
- **Pages Router:** decode API request bodies with Next's bundled iconv-lite (#4366)
- **Prefetch:** skip a URL a navigation would serve from its visited response (#4364)
- pipe Node streams passed to Pages API res.send (#4335)
- **Pages Router:** decode API request bodies with their declared charset (#4334)
- **Dynamic:** let App Router next/dynamic errors reach error.tsx instead of the loading component (#4245)
- **Cloudflare:** share one Workers Cache entry across hosts (#3924)
- **Cloudflare:** share one Response Store static Pages entry across hosts (#3898)
- **App:** stop retaining every route handler request on the Node server (#4328)
- **Pages:** emit close when a raw-body handler destroys a stalled upload (#4352)
- **Use Cache:** keep the arity of cached functions exported by name (#4287)
- **Use Cache:** compile "use cache" modules shipped inside node_modules (#4286)
- **Headers:** accept cookies().get({ name }) and make read-only cookie mutators throw when called (#4283)
- **Init:** stop writing native-module aliases to a missing empty-stub.js (#4325)
- **Response Store:** drop concurrent refreshes of a revision another write already replaced (#4307)
- **Next Intl:** run the catalog loader on experimental.messages catalogs (#4329)
- **Config:** keep tsconfig paths from overriding per-environment next/navigation (#4213)
- **Fetch Cache:** bypass the fetch cache in draft mode (#4318)
- **Image:** keep vinext/shims/image on the shim when next/image is user-aliased (#4264)

### Performance

#### App Router

- render only below the layouts a navigation holds (#4276)
- stop probing layouts before the render (#4273)
- resolve layout special errors from the render (#4269)

#### Misc

- **Pages Router:** keep the incoming Request when header filtering changes nothing (#4373)

### Contributors

- @exKAZUu
- @gengjiawen
- @Godsenal
- @Gourav224
- @hakarrr
- @james-elicx
- @williamrogersdev

## 1.3.1

### Bug Fixes

#### App Router

- don't hold a navigation's page for its metadata after a prefetched shell (#4285)
- render only the route tree for no-loading-boundary loading-shell prefetches (#4150)
- throw a slot intercept's metadata signals inside its own slot (#4266)
- keep the source route's title under a slot intercept and follow Turbopack's slot title order (#4240)
- keep the route's own title when a render throws notFound(), forbidden() or unauthorized() (#4238)
- classify an intercepted prefetch by its intercepting page (#4237)
- never reuse an automatic prefetch whose page rendered dynamically (#4231)
- never render a dynamically rendered page in an automatic prefetch (#4230)
- read the browser query in useSearchParams after hydration (#4250)
- canonicalize contextual RSC requests reached through a rewrite (#4253)
- match Next.js when a slot default or a page beside a slot's own not-found calls notFound() (#4224)
- render a sibling intercepting layout while its sync page suspends (#4225)
- render an ancestor loading boundary once below nested layouts (#4220)
- link client reference stylesheets as anonymous when crossOrigin is unset (#4192)
- render a parallel slot's own not-found inside the slot in the document (#4184)
- link client reference stylesheets with the configured crossOrigin (#4186)
- hint client reference scripts with the configured crossOrigin (#4181)
- hint client reference scripts with the CSP nonce (#4174)
- finish the navigation when a sibling intercepting layout doesn't render its page (#4172)
- render a parallel slot's own not-found inside the slot (#4168)
- render a sibling intercepting route's own forbidden and unauthorized (#4169)
- catch a parallel slot layout's notFound() above the layout rendering it (#4167)
- reset a segment's error boundary on a pathname change (#4166)
- stream client components that await at their top level (#4135)
- commit server-component HMR updates as transitions (#4164)
- catch a parallel slot's notFound() above its layout in the document (#4155)
- render a sibling intercepting route's own not-found (#4157)
- clear access boundaries on pathname change under intercepted routes (#4156)
- render built-in forbidden and unauthorized pages (#4154)
- commit search+hash and prefetched navigations as transitions (#4146)
- wrap every segment's not-found, forbidden and unauthorized boundaries in the tree (#4148)
- render the boundary above a layout that calls notFound() (#4145)
- let ancestor layout not-found boundaries catch page signals (#4137)
- defer full-render link re-prefetches of dynamic routes after cache invalidation (#4136)
- keep search-transition content on screen during response recovery (#4134)

#### Config

- honor the legacy experimental.cacheComponents key (#4284)
- percent-encode config redirect Locations like Next.js (#4139)
- honor statusCode on next.config redirects (#4140)

#### Misc

- **Dev:** keep vinext's next/\* shims out of the dependency optimizer (#4268)
- **Deploy:** let a legacy experimental.cacheComponents override the top-level key in project detection (#4306)
- **Router:** keep Pages data requests out of document redirects (#4299)
- **RSC:** stop including react-server-dom-webpack/static.edge in dev (#4272)
- default NODE_ENV to production for vinext-cloudflare deploy and vinext typegen (#4267)
- **Dev:** treat a dev lock left behind by a restart as stale (#4257)
- **Cache:** serve entries of a tag revalidated with a cacheLife profile stale until it expires (#4256)
- **Pages Router:** keep a middleware Cache-Control on getServerSideProps notFound pages (#4236)
- **Link:** drop queued prefetches once their Link unmounts or leaves the viewport (#4180)
- **Image:** preserve deprecated prop annotations (#4177)
- **Fonts:** infer formats for extensionless Google font URLs (#4178)
- **Prod Server:** default NODE_ENV to production in startProdServer (#4182)
- **Pages:** send the private no-store default on getServerSideProps redirects (#4141)
- **Metadata:** render openGraph emails, phone numbers, fax numbers and alternate locales (#4171)
- **Metadata:** accept a single openGraph video or audio entry like Next.js (#4143)
- **CLI:** default NODE_ENV to production in vinext start (#4153)

### Performance

#### App Router

- embed inline RSC chunks as UTF-8 bytes without a UTF-16 round trip (#4243)
- load ipaddr.js only on routes that render next/image (#4239)
- name client reference chunks in their Flight rows (#4194)
- load client reference loaders from their own chunk (#4193)
- escape RSC payload scripts only where HTML requires it (#4187)
- forward unchanged Fizz bytes in the SSR HTML transform (#4190)
- load the client entry's chunks at low priority (#4183)
- preload the RouteManifest chunk at low priority (#4185)

#### Link

- render plain links on the server without the client hooks (#4214)
- skip revalidating the navigation runtime on every Link render (#4202)
- skip repeated per-Link runtime and location work (#4189)
- reuse App Router prefetch module imports across prefetches (#4188)

#### Pages Router

- keep the App Router runtime off pages that don't use next/navigation (#4227)
- load page-owned client shims only on pages that use them (#4226)
- preload the page and \_app chunks in the initial HTML (#4223)

#### Server

- drop the React Flight stylesheet hint rewrite (#4242)
- fold response start tracing and after() close tracking into the deferred stream wrapper (#4210)
- read deferred streams directly and coalesce re-wrapped ones (#4209)
- read the RSC stream directly in the preload hint pass (#4211)

#### Misc

- **Client:** compile startup chunks eagerly with V8's explicit compile hint (#4247)
- **SSR:** render HTML with React's Node Fizz build on Node (#4191)
- **OG:** avoid resolving tracked imports twice (#4175)

### Contributors

- @Divkix
- @Godsenal
- @james-elicx
- @MumuTW
- @RaphaelFakhri
- @tannerlinsley
- @yoohahn

## 1.3.0

Read the [Vinext 1.3 release post](https://vinext.dev/blog/vinext-1-3) for the highlights.

### Features

- **Build:** emit hash-only client chunk and CSS file names (#3615)
- **App Router:** group client references by route (#3697)

### Bug Fixes

#### App

- keep route handler auth challenges after middleware's (#4050)
- order middleware Set-Cookie before route handler cookies (#4026)
- keep route handler request.signal aborting after GC (#4022)

#### App Router

- write the history entry before the destination replaces the page (#4127)
- only ship route handler paths the client needs (#4109)
- stop CSS-importing pages from reading searchParams in dev (#4031)
- load the browser route manifest from its own chunk (#4116)
- read the static export deployment version from the initial page (#3802)
- read the RSC compatibility ID from the page, not the bundle (#3797)
- suspend the tree during hard navigations so redirect boundaries can't loop (#4063)
- use React 19.3's #441 message for sanitized server errors (#4049)
- keep root params in stale page regeneration (#4004)
- stop dynamic = "error" searchParams from hanging the RSC stream (#4002)

#### Build

- honor user client entry, chunk and asset file names (#3614)
- stop prerender servers expiring idle keep-alive sockets (#4119)
- keep the build ID out of client JS (#4101)
- cache the Server Actions key and keep build IDs out of client JS (#3784)
- list Pages routes in \_buildManifest.js sortedPages (#4035)

#### Config

- match redirects, rewrites and headers sources with path-to-regexp (#4062)
- run config and matcher regexes as written, like Next.js (#4106)
- match i18n headers() only in their locale-prefixed form (#4088)
- substitute matched params into headers() keys and values (#4087)
- match headers() sources with path-to-regexp like Next.js (#4030)
- reject basePath: false rewrites to internal destinations (#4058)

#### Nitro

- keep Vite's build manifests out of the static output (#4086)
- run middleware before serving public files (#4065)
- serve public files that the router resolves (#4064)

#### Server

- fail `vinext start` when the port is in use (#4073)
- detect the locale of raw \_next/data URLs in NextURL (#4103)
- run JS Server Actions against the final route (#4061)
- decide progressive actions after late routing (#4037)
- skip progressive actions for multipart route handlers (#3905)

#### Misc

- **Pages Router:** stop shipping Pages API route paths to the client (#4129)
- **Hybrid:** ship App route handler patterns with hashed static segments (#4128)
- **Dev Overlay:** ignore window error events without an error value (#4126)
- **Optimize Imports:** only stop at use client modules in RSC (#4102)
- **Image:** bundle ipaddr.js in production server builds (#4105)
- **Actions:** resolve progressive bound references through the route-scoped manifest (#4089)
- **Actions:** authorize server references in fetch action arguments (#3991)
- **Optimize Imports:** support @heroui/react in Server Components (#4099)
- **Use Cache:** match Next.js erroring searchParams in "use cache" pages (#4028)
- **Pages:** keep res.revalidate() in-process when the App entry has no context (#4032)
- **Image:** allow getImageProps in Server Components (#4055)
- apply config and middleware headers to external rewrites like Next.js (#4081)
- order next.config Set-Cookie like Next.js (#4054)
- **Cache:** skip CDN purges for paths only force-dynamic routes serve (#4076)
- **Pages:** support res.appendHeader in API routes (#4051)
- **Cache:** batch CDN tag purges per request and log purge failures (#4074)
- resolve nothing for rewrite destinations outside basePath (#4059)
- **OG:** import @vercel/og again after a failed import (#4052)
- **Middleware:** run Node middleware against the server's own origin (#4033)
- **Init:** upgrade a declared @vitejs/plugin-react below vinext's peer range (#4047)
- **Plugins:** skip unsupported @vitejs/plugin-react copies the app resolves (#4043)
- **Dynamic:** keep the request that starts a server next/dynamic load alive until it settles (#4046)
- **Prod Server:** don't serve Pages public files outside basePath (#4025)
- **Cloudflare:** keep the request that starts isolate-shared work alive until it settles (#4024)

### Performance

#### App Router

- preload only the rendered route's client references during SSR (#4114)
- walk client reference graphs once for every reference (#4112)
- follow only the barrel re-exports a client reference uses (#4111)
- cache client reference group exclusion checks per module (#4110)

#### Misc

- **Pages:** keep dev Pages client asset dependency lists across loads (#4108)
- **Config:** compile headers() param templates once per param set (#4098)

### Contributors

- @Arthur031221
- @caumeira
- @james-elicx
- @owjs3901
- @pitahashi
- @tamujin
- @Tiscs

## 1.2.1

### Bug Fixes

#### App Router

- match prefetch and visited cache entries for // pathnames on the app origin (#3999)
- keep router.prefetch destinations for // pathnames on the app origin (#3987)
- keep RSC request URLs for // pathnames on the app origin (#3981)
- don't report a platform-cancelled render as a server error (#3994)

#### Misc

- **Dev:** stop Pages Worker deps re-optimizing during Cloudflare startup (#4019)
- **Build:** resolve output-root externals from nested chunks (#4021)
- **Init:** set up Tailwind PostCSS when Next uses the Turbopack loader (#4016)
- **Dev:** stop defaulting the vite dev port to 3000 (#4009)
- **Cloudflare:** serve Vite module URLs before runWorkerFirst in dev (#4010)
- **Deps:** require React 19.3.1 (#3995)
- **Headers:** share RequestCookies method symbols across shim module instances (#4001)
- **Nitro:** stop generating Nitro SWR route rules from revalidate exports (#3979)
- **Head:** drop on\* attributes in any case from next/head tags (#3984)
- **Middleware:** match matcher paths case-sensitively like Next.js (#3978)
- **Build:** compile "use cache" imports in browser Web Workers as references (#3980)
- **Server:** 404 absolute-form request targets on Node entries (#3986)
- **Navigation:** never treat a same-origin // pathname as a protocol-relative local path (#3992)
- **Image:** keep encoded dot segments in \_next/static sources literal on Workers (#3982)
- **Image:** reject image sources whose dot segments resolve to a protocol-relative path (#3983)
- **Server:** only trust NextRequest.ip/geo from Cloudflare metadata or a trusted proxy (#3989)
- **i18n:** keep relative hrefs on the configured locale domain (#3990)

### Performance

- replace deprecated parseAst and read imports from oxc's module record (#3997)

### Contributors

- @james-elicx

## 1.2.0

Read the [Vinext 1.2 release post](https://vinext.dev/blog/vinext-1-2) for the highlights.

### Features

- **Init:** add --name to set the Cloudflare Worker name (#3863)

### Bug Fixes

#### Actions

- answer a plain 500 when a form action without JavaScript throws (#3903)
- send a failed fetch action's result as a rejected promise (#3902)
- evaluate server action modules outside the request scope (#3823)

#### App Router

- honour data-scroll-behavior="smooth" during route-change scroll (#3958)
- bound dynamicParams=false static-param checks to the request (#3930)
- proxy external config rewrites with middleware's request headers (#3885)
- gate SSR useSearchParams() in cacheComponents cache candidates (#3878)
- treat host-derived nextUrl reads as dynamic in route handlers (#3857)
- ignore non-Flight prefetch responses (#3826)
- drop an unauthorized interception source from non-RSC server actions (#3808)

#### Build

- honour clientOutDir for the client environment (#3952)
- limit the plugin-rsc scan glob workaround to 0.5.36 and 0.5.37 (#3970)
- keep server-only imports from middleware and API routes out of Pages client bundles (#3936)
- compile Server Function imports in browser Web Workers as references (#3819)
- reject server-only imports in browser Web Worker bundles (#3815)

#### Cache

- don't store an unstable_cache result under arguments changed before its callback ran (#3969)
- key and send cached fetch requests as they were when fetch was called (#3948)
- key ArrayBuffer and typed array body chunks by their bytes (#3942)
- keep in-memory tag invalidations from expiring (#3941)
- tag encoded Pages ISR paths with their decoded identity (#3940)
- key cached fetch bodies built into a Request (#3884)
- treat x-api-key as a credential for shared response caches (#3879)
- key fetch cache and dedupe by cf.resolveOverride (#3874)
- key oversized cache identities by a SHA-256 digest (#3876)
- rerun an unstable_cache nested in another's callback (#3867)
- keep fetch patching out of next/cache client graphs (#3855)
- key unstable_cache by an unambiguous, fixed-size digest (#3847)
- key unstable_cache by callback source even with keyParts (#3822)
- reject forged captures for inline "use cache" functions (#3812)

#### Cloudflare

- never follow a redirect during deploy-time path discovery (#3932)
- make --warm-cache-include-fallbacks a no-op (#3906)
- answer a stored page's conditional request as Next.js does (#3832)
- never store a conditional request's 304 in the Response Store (#3827)
- keep Workers Cache off Worker-wide in every generated config (#3820)
- scaffold runWorkerFirst for public files during init and apply middleware's request overrides (#3804)

#### Config

- match Next.js skipTrailingSlashRedirect behavior (#3946)
- collapse tab/newline-separated leading slashes in redirect destinations (#3935)
- match Next.js redirect query encoding and escape client rewrite params (#3810)

#### Dynamic

- add next/dynamic preload metadata to transpilePackages dependencies (#3793)
- only add a Suspense boundary for ssr: false or a loading component in the App Router (#3791)
- render the same element shape on the client so useId matches (#3792)
- render script preloads inside the next/dynamic Suspense boundary (#3790)
- key next/dynamic preloads for modules outside the Vite root (#3786)

#### Image

- emit the image endpoint under basePath like Next.js (#3961)
- admit Workers App Router image requests through middleware (#3890)
- answer 400 for a local image source that yields no image (#3943)
- fetch local image sources through middleware (#3937)
- admit App Router Node image requests through middleware (#3881)

#### Pages

- only expose res.revalidate() on API route responses (#3938)
- keep rendering and storing getStaticProps pages whose response was sent (#3873)
- render shared ISR status pages for their own pathname (#3856)
- splice custom Documents at per-render placeholders (#3850)
- splice the page at <Main /> instead of matching marker text in Document data (#3829)
- regenerate stale ISR entries with a full document render (#3861)
- keep raw-text markup out of the ISR shell splice (#3852)
- reject server-only behind a "use server" directive in Pages-only client builds (#3828)
- compare getStaticPaths catch-all params element-wise (#3824)
- keep header and cookie redirect conditions out of the client bundle (#3825)
- strip data exports assigned inside nested statements from client builds (#3818)

#### Pages Router

- honour data-scroll-behavior="smooth" during the shallow scroll reset (#3964)
- serve stored getStaticProps entries without rerunning getStaticPaths (#3928)
- route .html request paths as written in dev (#3934)
- keep the Host header out of the production request path (#3925)

#### Server

- cancel discarded response bodies with the request signal's reason (#3945)
- log uncaught errors on running servers instead of crashing (#3929)
- stop serving public files through double-encoded path aliases (#3846)

#### Misc

- **Middleware:** apply a rewrite that also carries x-middleware-next (#3951)
- **Deps:** require @vitejs/plugin-rsc 0.5.37 to bind Server Action closures to their action id (#3947)
- **Dev:** never honor a client-supplied forwarded middleware context (#3939)
- **Script:** escape <script openers in hoisted beforeInteractive bodies (#3933)
- **Fetch Cache:** keep no process-wide state from fetches outside a request (#3926)
- **Dev:** keep original stack trace frames within Vite's server.fs rules (#3927)
- **Rewrites:** stop host captures from retargeting the external rewrite proxy (#3895)
- **Routing:** serialize rewrite destination templates and route dev data by raw path (#3872)
- **Middleware:** apply page matchers to raw Pages data URLs (#3893)
- **Prerender:** write /index artifacts apart from the root page's (#3888)
- **PPR:** key fallback shells apart from the pages of their literal paths (#3891)
- **Preview:** run Node Pages Router builds in vite preview (#3839)
- serve client build files outside \_next/static before routing (#3838)
- **Metadata:** substitute streamed icon keys with a replacer function (#3868)
- **Router:** route hybrid Pages fallbacks by the raw request pathname (#3859)
- **Init:** disable the Workers Cache left by an earlier setup when switching CDN cache (#3814)
- **i18n:** detect locale prefixes case-insensitively before config rule matching (#3811)

### Performance

- **Cloudflare:** skip getStaticPaths when Workers Cache revalidates a stored Pages entry (#3960)
- **Pages Router:** skip getStaticPaths when Response Store regenerates a stored entry (#3959)
- **App Router:** forward large non-hint Flight rows instead of carrying them (#3717)

### Contributors

- @james-elicx
- @jeffreywescott
- @jgeurts
- @MattieTK
- @williamrogersdev

## 1.1.0

### Features

- **Prerender:** write a page's special error that escapes the shell with its status (#3716)

### Bug Fixes

#### App Router

- render an encoded static page instead of its dynamic sibling (#3776)
- bound a prefetched layout redirect by the probe's cacheLife (#3754)
- follow redirect() from a prefetched Link navigation (#3749)
- authorize an interception source as a direct request to it (#3654)
- resolve an interception source through its proxy rewrite (#3648)
- restore streamed metadata and the \_\_next_f mirror for the stack's deploy-suite regressions (#3736)
- put generated metadata in <head> of a page that may be stored, as Next.js does (#3714)
- stream a special error a Suspense boundary caught as a 200, as Next.js does (#3711)
- store an RSC-first ISR render with its real status, and never cache unmatched 404s (#3710)
- keep a shallow history write made after the optimistic shell commits (#3706)
- store a page's special-error render in the ISR cache (#3702)
- stop refetching a page that redirects to itself; remove the leftover page probe (#3701)
- let only the render decide whether a page is dynamic (#3698)
- leave streamed generated metadata out of loading-shell prefetches (#3705)
- share React cache() between generateMetadata and the page render (#3660)

#### Cache

- hash use cache argument keys synchronously so hits resolve before the shell flushes (#3783)
- use Flight arguments for cache identity and replay (#3600)
- accept a class as the cache adapter's default export and reject non-callable exports with a clear error (#3480)

#### Server

- compress RSC responses in the production server (#3732)
- propagate client disconnects to request signals (#3692)
- redirect repeated slashes and backslashes like Next.js (#3684)

#### Misc

- **Pages Router:** keep an encoded dynamic render out of its sibling's ISR entry (#3777)
- **Fonts:** ignore font caches written before the path-free format (#3770)
- **Fonts:** write cached font CSS without the checkout's path (#3530)
- **Image:** send x-nextjs-cache and x-vinext-cache: MISS on /\_next/image responses (#3734)
- **Headers:** stop completed connection probes leaking their caller's async context (#3731)
- **Middleware:** accept variable-length alternation branches in matcher safety analysis (#3663)
- **Cloudflare:** render Response Store and Workers Cache regenerations and warm-ups whole (#3737)
- **Dev:** keep the dev server alive when a request body is cancelled (#3726)
- **Use Cache:** serve stale entries and regenerate them in the background (#3713)
- **Config:** pass the real defaultConfig to function-form next.config (#3687)
- **CSS:** derive drafts.customMedia from lightningCssFeatures.include (#3681)
- **Pages:** pass the original data URL as req.url in the Worker request stage (#3472)
- **Use Cache:** regenerate entries past their expire instead of serving them (#3703)
- **Cjs:** drop the CommonJS export facade from ESM like Next.js (#3667)

### Performance

- **App Router:** stop probing the page before RSC renders (#3699)

### Contributors

- @Adnan-Husayn
- @AhmedElBanna80
- @james-elicx
- @mhsnook
- @SisyphusZheng
- @sppidy
- @Tiscs

## 1.0.1

### Bug Fixes

#### Dev

- keep vite-plugin-commonjs out of vinext's inlined deps during the dep scan (#3620)
- ignore client-supplied forwarded middleware context (#3617)
- pre-bundle use-sync-external-store in the App Router client (#3542)
- ignore generated .vinext files in the watcher (#3556)

#### Shims

- null a framed GET/HEAD body on a NextRequest's Request input (#3649)
- drop a framed GET/HEAD body from a Request init in NextRequest (#3621)
- keep a Request init's method, headers and body in NextRequest (#3612)
- support stable catchError and retry APIs (#3566)

#### Misc

- **Cache:** separate browser headers from framework storage policy (#3540)
- **Cloudflare:** serve prerendered Pages Router from Static Assets (#3603)
- **Nitro:** serve App Router apps in Nitro dev and preview (#3608)
- **Pages:** include locale in domain ISR cache identity (#3598)
- **App Router:** release the refresh abort handle once supplemental requests settle (#3572)
- **Build:** prerender before emitting standalone output (#3579)
- **CLI:** recognize symlinked vite entrypoints (#3571) (#3573)
- **Config:** preserve quoted JSON in dotenv files (#3568)
- **Router:** preserve middleware and rewrites for missing static assets (#3541)
- **Cloudflare:** support colon cache tags in KV (#3569)
- **Plugins:** accept HTML comment end variants in request prescan (#3574)
- **Tracing:** forward native Workers span metadata (#3564)
- **Init:** list Response Store deployment in next steps (#3536)

### Performance

#### Build

- skip vite-plugin-commonjs for modules it never rewrites (#3594)
- skip the scan-time typeof window fold when it cannot change imports (#3596)
- reuse OG HarfBuzz patch and jsx-in-js transforms across passes (#3590)
- skip stylesheet processing in RSC scan builds (#3589)
- prefilter optimize-imports matcher on quoted package source (#3550)
- skip unused sourcemaps in vinext source transforms (#3552)
- avoid repeated realpath calls in middleware export validation (#3553)

#### SSR

- track dynamic usage without loading the next/headers implementation (#3558)
- stop loading browser runtime modules for shared helpers (#3559)
- import the render abort check without server-only modules (#3549)

#### Misc

- **Pages:** stop the export-all transform filter from backtracking (#3606)
- **Pages:** avoid repeated SSR asset manifest scans (#3599)
- **OG:** speed up OG asset readFileSync scan and package-root lookups (#3588)
- **Plugins:** prescan for require.context calls before parsing (#3562)
- **App Router:** keep the route scanner out of the RSC runtime graph (#3557)
- **Plugins:** skip parsing modules without rewritable dynamic requests (#3555)
- **Dev:** keep the App Router combined handler external in dev (#3548)

### Contributors

- @ash1day
- @h-a-n-a
- @james-elicx
- @jantimon
- @NriotHrreion
- @SammyTourani
- @Yi-111-a

## 1.0.0

### Features

- share one cached HTML, RSC and loading-shell entry across the query strings of a static App Router page, as Next.js does, on KV, in-memory, Workers Response Store and Static Assets, and on Workers Cache for paths its deploy manifest marks static (#3462, #3463, #3465, #3490, #3531)
- match Next.js for `useSearchParams()` and client page `searchParams` on cacheable App Router pages: server rendering shows the nearest `<Suspense>` fallback and the browser renders the real query after hydration (#3455, #3457)
- cache App Router pages only when Next.js would treat the route as static or SSG, default them to `revalidate = false`, never store a render that used a dynamic API, and send Next.js's never-cache header on pages that can't be static (#3451, #3452, #3453, #3454, #3456, #3461, #3489, #3500)
- **Init:** default Cloudflare projects to cf (#3504)
- **Init:** detect css modules and auto-install compatibility workarounds (#3059)
- **Cloudflare:** add read-only Static Assets prerender cache (#3344)
- **CLI:** stabilize cache warming flags (#3502)

### Bug Fixes

#### Check

- report next.config options vinext ignores or honours (#3508)
- refresh import and library support entries (#3507)
- stop false positives in the project structure scan (#3506)

#### Cloudflare

- use cf/config for typed configuration (#3535)
- remove manual binding provisioning steps (#3529)
- allow KV namespace autoprovisioning (#3528)
- replace deploy prerendering with cache warming (#3340)
- rename cdnAdapter to workersCacheCdnAdapter (#3503)

#### Misc

- **App Router:** keep cached export Flight URLs out of navigation (#3522)
- pass `generateStaticParams` the parent params from a route's own layouts rather than from a sibling page (#3493)
- keep serving the previous entry when an App Router page regeneration fails, and send the request's params and pathname on cached RSC responses (#3459, #3460)
- **Metadata:** keep streamed icon keys opaque (#3518)
- **Init:** tidy edits to existing Vite configs (#3515)
- **Dev:** stabilize next-intl cold rendering and hydration (#3513)
- **Prerender:** surface render errors in build output (#3514)
- **Vinext:** support Worker imports during prerender and test Static Assets (#3405)

### Contributors

- @james-elicx
- @NriotHrreion

## 1.0.0-beta.13

### Features

- support direct `vite dev` and `vite build` commands with vinext's development, prerendering, and Cloudflare deployment lifecycle (#3381)
- **Cloudflare:** support cf Build Output deployments (#3230)

### Bug Fixes

#### Cache

- admit metadata routes to the CDN cache on their own Cache-Control (#3449)
- replay "use cache" params under the original cache key (#3430)
- keep "use cache" pages with props prerenderable (#3421)

#### Misc

- **OG:** support @vercel/og 1.0.3 on Node and Workers (#3409)
- align Pages Router navigation with Next.js for URL objects, repeated slashes, dynamic routes, and browser history in development and production (#3354, #3367, #3368)
- **Build:** keep browser client out of multi-stage server outputs (#3440)

### Performance

- **Build:** look up action owner modules once per build pass (#3415)

### Contributors

- @james-elicx
- @mhsnook
- @shortstuffsushi

## 1.0.0-beta.12

### Bug Fixes

- **Constants:** guard Node feature detection in browser imports (#3394)
- **Navigation:** clear pending links on server action redirects (#3393)
- **Head:** serialize adjacent head tags without whitespace nodes (#3391)
- **Cache:** protect cache function references (#3385)
- detect Wrangler with Bun on Windows (#3364)
- **Cache:** isolate divergent App Router route identities (#3357)
- **Metadata:** enforce static params for image routes (#3358)
- **Dev:** initialize App instrumentation in the RSC runner (#3363)
- **Dev:** pre-optimize Pages hydration runtime (#3356)
- **Pages:** preserve production CSS graph order (#3314)
- **Pages:** include resolved CSS aliases in dev manifest (#3355)
- **App Router:** send anonymous crossOrigin on dynamic preloads and bootstrap hints (#3327)

### Performance

- **Render:** batch Flight chunks and optimize render hot paths (#3402)
- **Render:** batch inline RSC chunks (#3397)

### Contributors

- @camc314
- @james-elicx
- @lyzno1
- @matthewp
- @snhsish
- @yaner-here

## 1.0.0-beta.11

### Features

- **Tracing:** emit built-in request, rendering, fetch, metadata, and response spans across the App and Pages Routers (#3296)
- **Tracing:** add Next.js-compatible OpenTelemetry instrumentation with Sentry and Cloudflare Workers tracing support (#3261)
- **Response Store:** support for sharded durable objects (#3301)

### Bug Fixes

- **Config:** prioritize explicit aliases over tsconfig paths (#3347)
- **Cache:** bypass shared lookup for force-dynamic routes (#3346)
- **Build:** defer user imports until request initialization (#3345)
- **Cloudflare:** prewarm KV through deployed Workers (#3324)
- **Dev:** optimize Chakra UI barrel imports (#3317)
- **Check:** ignore build output from other toolchains (#3231)
- **Build:** preserve bundled Nitro service exports (#3312)
- **Server:** align user agent parsing with Next.js (#3202)
- **Pages:** serve dynamic Pages Router routes under the Nitro preset (#3197) (#3204)
- **Cache:** expose response store entrypoints in dev (#3306)

### Contributors

- @AhmedElBanna80
- @hyoban
- @james-elicx
- @JamesbbBriz

## 1.0.0-beta.10

This release includes a new caching library for apps targeting Cloudflare Workers, called Workers Response Store. It is designed to fill the gaps that our other Cloudflare cache adapters struggled with; efficient cache warming, durable backing stores, stable ISR and revalidation, and better internal control of the cache.

To find out more, check out our [caching docs](https://github.com/cloudflare/vinext/blob/main/docs/caching.mdx). Going forward, the Workers Response Store will be our recommended choice for caching due to the flexibility it provides, and over the coming weeks it shall be stabilised following community feedback.

### Features

#### Build

- support independently deployed worker stages (#3155)
- select adapter-owned worker stages (#3150)
- define adapter-owned worker stages (#3142)

#### Cache

- stream response-store cache misses (#3200)
- seed RSC during response-store warmup (#3196)
- add Workers Response Store POC (#3192)

#### Misc

- **Cloudflare:** scaffold Response Store Wrangler config (#3249)

### Bug Fixes

#### Cloudflare

- declare response store durable object export (#3262)
- restore bounded probe scheduling (#3171)
- reduce staged CDN probe work (#3168)

#### Misc

- **CSS:** preserve url assets with deployment IDs (#3263)
- **Init:** simplify dependent cache prompts (#3255)
- **Isr:** ignore interception context on HTML renders (#2915)
- **App Router:** dedupe next/dynamic module preloads (#3186)
- **Cache:** preserve staged cache invalidation parity (#3158)
- **Build:** preserve staged prerender routing (#3151)
- **Cache:** resolve CDN admission from matched route kind (#3160)

### Contributors

- @james-elicx
- @JamesbbBriz
- @keeltrace

## 1.0.0-beta.9

### Features

#### Cache

- classify and warm static Route Handlers (#3113)
- probe Pages Router cacheability (#3098)
- deploy probed manifests in two stages (#3093)
- probe App Page cacheability on staged Workers (#3091)

#### Misc

- **Cloudflare:** prewarm canonical ISR RSC requests (#3002)

### Bug Fixes

#### Cloudflare

- finalize CDN version metadata output (#3137)
- harden post-deploy readiness checks (#3136)
- classify CDN cacheability per concrete route (#3115)
- discover prewarm paths from staged worker (#3090)
- verify Worker version IDs during CDN warmup (#3072)
- complete warmup response and promotion contracts (#3046)
- harden canonical RSC warmup end to end (#3040)

#### Misc

- **Cache:** preserve Cache Components ownership during probing (#3103)
- **Cache:** gate CDN admission on probed routes (#3092)
- **App Router:** support soft navigation in static exports (#3112)
- **Build:** support trailing-slash static exports (#3081)
- **App Router:** validate interception context identity (#3078)
- **App:** authenticate static file signals (#3077)
- **Build:** validate CDN warm discovery and deploy inputs (#3057)

### Contributors

- @james-elicx

## 1.0.0-beta.8

### Features

- experimental support for React Compiler via react: { compiler: true } (#3005)

### Bug Fixes

- **Build:** avoid workerd cwd in module identity (#3007)

### Contributors

- @james-elicx
- @jlucaso1

## 1.0.0-beta.7

### Bug Fixes

#### App Router

- route server actions through their owning pages (#2520)
- restore shallow history tree snapshots (#2885)
- preserve static hydration search params (#2944)
- settle optimistic search navigations (#2952)
- retain shared layouts across loading shells (#2940)
- match current navigation identity (#2876)
- retain loading shell prefetches (#2938)

#### Build

- preserve bundled ESM module identity (#2942)
- preserve portable CommonJS module identity (#2826)
- preserve require export conditions (#2881)
- support deployed web worker graphs (#2314)
- make vinext shim chunk rule reachable for installed copies (#2795)

#### Misc

- **Cache:** inherit route revalidate for tagged fetches (#2985)
- **Security:** validate supplemental interception selectors (#2976)
- **Router:** refresh retained parallel routes (#2880)
- **Pages Router:** emit dev build ID in next data (#2962)
- **Cache:** reject unserializable use cache results (#2954)
- **Pages:** align GSSP client transitions (#2240)
- **Fonts:** normalize self-hosted URLs on Windows (#2934)
- **RSC:** web crypto subtle api is unavailable in non-secure contexts (#2929)

### Contributors

- @james-elicx
- @Jbithell
- @NriotHrreion

## 1.0.0-beta.6

### Features

- **Use Cache:** support callable cached functions with rsc plugin api (#2156)

### Bug Fixes

#### App Router

- reject unverified Worker prerender params (#2901)
- preserve request.cf in route handlers (#2886)
- preserve valued RSC queries through routing (#2883)
- bail out static search params rendering (#2882)
- expose not-found fallback flight payload (#2349)
- prefetch root-param segment trees (#2856)
- preserve full prefetch stale windows (#2851)

#### Build

- support Pages Router ESM externals (#2877)
- preserve server export conditions (#2918)
- bundle image-size in vinext (#2913)
- define process.browser per environment (#2899)
- preserve transitive external versions (#2887)

#### Cache

- preserve binary fetch response bodies (#2907)
- ISR cache should store the framework preload header (#2900)
- vary use cache entries by root params (#2847)
- keep encoded dynamic prefetches learning-only (#2866)
- delegate CDN header cleanup to adapters (#2797)

#### Misc

- **Headers:** preserve config Link headers alongside React preload links (#2791)
- **Pages:** keep charset first in custom document heads (#2909)
- **Font:** not emitting 400 as default value when font weight is omitted (#2796)
- **Use Cache:** allow literal exports from use-cache files (#2906)
- **Router:** preserve basePath in Pages Router events (#2888)
- **RSC:** preserve BOM bytes in embedded Flight chunks (#2905)
- **Pages:** align middleware rewrite navigation (#2891)
- **Config:** preserve native TypeScript dynamic imports (#2353)
- **Prerender:** cache use-cache metadata routes (#2848)
- **Prerender:** expose the production build phase (#2846)

### Contributors

- @james-elicx
- @lyzno1
- @MaxtuneLee
- @NathanDrake2406
- @NriotHrreion
- @ting-hong-shieh

## 1.0.0-beta.5

### Features

- **Client:** expose host React to Module Federation remotes (#2828)

### Bug Fixes

#### App Router

- hand off zero-stale prefetches (#2801)
- pass rewrite validation to source middleware (#2798)
- keep server metadata out of RSC payloads (#2769)
- stop flooring dynamic prefetch stale times (#2757)
- validate external RSC rewrites before proxying (#2754)
- let concrete Pages routes win middleware rewrites (#2730)
- keep mounted-slot RSC responses no-store (#2728)
- authorize the interception source route before rendering it (#2733)
- reject Route Handlers as interception source routes (#2732)
- preserve page result render ordering (#2760)
- render pages before consuming layouts (#2751)
- honor cacheLife stale on the client router (#2708)

#### Build

- throw error if there is `_next` folder inside the public folder (#2814)
- exclude filtered require.context modules (#2736)
- recognize Vite dist client aliases (#2750)
- support dynamic package subpath imports (#2746)
- skip unhelpful precompressed variants (#2712)

#### Middleware

- align encoded path matching (#2802)
- preserve safe origins for double-slash redirects (#2766)
- preserve headers for empty override value (#2767)
- stop restoring credentials middleware deleted before external rewrites (#2739)

#### Pages

- apply fallback rewrites after API misses (#2827)
- run middleware before image endpoint (#2776)
- preserve raw data URLs for middleware (#2775)
- preserve gSSP headers on redirects (#2771)
- preserve not-found response headers (#2773)
- support bodyless API responses (#2772)
- refresh next/head tags when regenerating ISR HTML (#2729)

#### Server

- prevent bot user-agent regex backtracking (#2765)
- evaluate lazy route modules outside the request context (#2740)
- transfer request bodies into NextRequest instead of teeing (#2741)
- support Node production entry contracts (#2749)
- reject unsupported static asset methods (#2714)
- honor static freshness validators (#2715)
- use weak comparison for If-None-Match (#2710)
- serve static assets with standard MIME types (#2713)

#### Misc

- **Dev:** adopt initial Pages stylesheets in Vite (#2825)
- **CSS:** resolve Sass tsconfig path aliases (#2824)
- **Fetch Cache:** honor RequestInit in request dedupe (#2762)
- **Script:** reject event attributes in hoisted HTML (#2763)
- **Actions:** run redirect targets through full request pipeline (#2785)
- **Pages Router:** stream piped API responses with backpressure (#2735)
- **Router:** minimize client rewrite manifests (#2734)
- **Create Vinext App:** generate next env on first run (#2768)
- **Cache:** bypass shared "use cache" entries in draft mode (#2744)
- **Document:** HTML-escape NextScript.getInlineScriptSource output (#2727)
- **Navigation:** reuse router.prefetch payloads during navigation (#2709)
- **Metadata:** preserve Content-Length for fully buffered responses (#2703)
- **Image:** match Next.js 16 default image sizes (#2704)

### Contributors

- @Boyeep
- @james-elicx
- @kdy1
- @NathanDrake2406
- @NriotHrreion
- @tomvoss

## 1.0.0-beta.4

### Bug Fixes

#### App Router

- install default not-found boundary (#2670)
- scope dynamic params by segment (#2228)
- honor client cache stale times (#2449)
- resolve interception-only RSC targets (#2256)
- preserve hash query navigation semantics (#2669)
- reconcile streamed metadata icons (#2320)
- align prefetch server protocol (#2318)

#### Pages

- preserve live Set-Cookie header arrays (#2689)
- normalize decoded edge responses (#2668)
- propagate Document script security props (#2044)

#### Misc

- **Pages Router:** load custom \_app/\_document via resolved file paths in dev (#2692)
- **CSS:** load Sass partials from paths containing tildes (#2691)
- honor build --mode dotenv files (#2523)
- **Build:** normalize jsx-in-js module ids on Windows (#2687)
- **RSC:** handle Windows paths in client reference dedup (#2686)
- **Cache:** preserve prerendered page cache tags (#709)

### Performance

- **App Router:** serialize streamed metadata once (#2675)

### Contributors

- @james-elicx
- @MaxtuneLee
- @WilliamK112

## 1.0.0-beta.3

### Features

- **Metadata:** support viewport fields and parent resolution (#2644)

### Bug Fixes

#### Metadata

- add meta's 2024 crawler UAs to the html-limited bot list (#2666)
- pass parent to cached resolvers with default or rest p… (#2660)
- pass parent to regular metadata resolvers (#2646)

#### Shims

- preserve basePath config in NextURL clones (#2647)
- preserve response cookie metadata (#2635)
- reject invalid NextResponse JSON bodies (#2634)

#### Misc

- **App:** log RSC render errors on the dev-server terminal (#2667)
- **Router:** replace stale optimistic layouts across dynamic params (#2609)
- **Link:** interpolate Pages Router dynamic hrefs (#2657)
- **Init:** complete an existing Cloudflare config instead of only adding to it (#2653)
- **i18n:** align Accept-Language locale selection (#2648)
- **Fonts:** keep immutable font assets query-free (#2605)
- **Font Google:** share SSR collection state via globalThis (#2607)
- **Pages:** isolate on-demand revalidation requests (#2495)
- **Server:** defer after callbacks until response close (#2649)
- **App Router:** stream nested loading boundaries (#2641)
- honor custom TypeScript config path (#2633)
- **Headers:** retain mutable cookie metadata (#2636)
- **Build:** support package validation on Windows (#2638)

### Performance

- **Build:** cache repeated compatibility transforms (#2578)
- **Build:** split react-dom/server into its own client chunk (#2604)

### Contributors

- @akim136
- @blitss
- @Boyeep
- @james-elicx
- @MrIago
- @NathanDrake2406
- @piffie
- @ponharu

## 1.0.0-beta.2

### Features

- **Types:** ship Next-compatible types without Next.js (#2612)

### Bug Fixes

#### Pages

- match encoded string static paths (#2629)
- isolate static render router state (#2583)
- validate redirect destinations consistently (#2586)
- preserve data route path identity (#2580)
- populate route in app initial props router (#2623)

#### Misc

- **Check:** exclude test-runner files from app compatibility scans (#2596)
- **App Router:** stream generated metadata after the document shell (#2619)
- **Cache:** isolate draft route responses (#2591)
- **Middleware:** align unsafe matcher validation (#2599)
- **Dev:** refresh routes after server restarts (#2588)
- **Cache:** guard 'use cache' key against Cloudflare KV's 512-byte limit (#2606)
- **Config:** keep page extensions out of module resolution (#2594)
- **Navigation:** avoid rewriting URL for history metadata (#2615)
- **OG:** resolve dot-hash wasm fallbacks (#2608)
- **Router:** avoid repeated App path decoding (#2556)
- **App Router:** preserve Flight stream framing (#2579)
- **Shims:** align public API with vendored Next types (#2617)

### Contributors

- @blitss
- @exKAZUu
- @james-elicx
- @lyzno1
- @NathanDrake2406

## 1.0.0-beta.1

### Bug Fixes

#### App Router

- preserve streamed metadata placement parity (#2572)
- delay dynamic SSR stream pulls (#2575)
- handle redirects in route-miss fallbacks (#2553)
- preserve semicolons in redirect digests (#2487)

#### Pages

- preserve missing page props on errors (#2568)
- align preview mode behavior (#2561)
- mark auto exports in next data (#2569)
- normalize i18n router URLs (#2565)
- preserve fast refresh state (#2544)

#### Misc

- **Build:** gate native typeof window folding (#2574)
- pass server externals to Nitro traceDeps (#2521)
- **Build:** honor inline next config for static export (#2543)
- **Routing:** discover dot-directory routes (#2531)

### Performance

- **Build:** use native typeof window folding (#2564)
- **Pages:** reuse dev stylesheet dependency analysis (#2550)

### Contributors

- @james-elicx
- @LubomirGeorgiev
- @NathanDrake2406
- @WilliamK112

## 1.0.0-beta.0

### Features

- **Init:** mark CDN warmup flag experimental (#2533)
- **Cloudflare:** warm prerendered paths before deploy (#2481)
- **Cloudflare:** populate kv cache from prerendered routes (#2509)
- **Create:** add create-vinext-app (#2483)
- **Build:** require Vite 8 (#2486)
- **Init:** default to Workers Cache on Cloudflare (#2482)

### Bug Fixes

- **Init:** use built Wrangler config for deploy script (#2532)
- **App Router:** stop varying RSC responses by Accept (#2526)
- **App Router:** preserve client state during action revalidation (#2517)
- dev-server polish batch — HTML charset, client global polyfill, trailingSlash image endpoint (#2512)
- **Check:** mark cache components partially supported (#2507)
- **Config:** tsconfig paths — longest-prefix matching and stylesheet-scoped aliases (#2504)

### Performance

- **Build:** filter virtual module hooks (#2519)

### Contributors

- @camc314
- @james-elicx
- @southpolesteve

## 0.2.1

### Bug Fixes

#### App Router

- limit mounted slot cache variants (#2497)
- omit pending RSC cache state for query renders (#2488)
- isolate global not-found css (#2444)
- expose app rewrites to pages data clients (#2468)
- publish committed no-prefetch navigations (#2469)
- cache segment prefetches by rendered search params (#2477)
- skip readiness waits for speculative prerenders (#2457)
- align app static ISR lifecycle (#2472)
- reuse metadata rewrite prefetches (#2455)
- avoid runtime route-tree prefetch sizing (#2467)
- start optimistic prefetches immediately (#2440)
- normalize rsc reference validation ids (#2480)
- send deployment id on RSC responses (#2452)
- separate header-only full-route rsc requests (#2445)
- preserve app rewrite filtering (#2441)
- revalidate dynamic intercepted actions (#2443)
- evict segment prefetches under memory pressure (#2466)
- honor basePath false rewrites (#2370)
- preserve rewritten route identity (#2358)
- support styled-jsx from next (#2341)

#### Pages

- align middleware data prefetch caching (#2451)
- honor basePath false rewrites (#2442)
- normalize data routes for trailing slash middleware (#2470)
- align prerender functional parity (#2471)
- enforce reactStrictMode by wrapping client root in <StrictMode> (#2433)
- preload initial dev stylesheets (#2423)
- route dotted dynamic paths in dev (#2424)

#### Misc

- fully elide inline type-only import specifiers (#2498)
- **Config:** escape destination query params (#2494)
- **Link:** avoid reusing dynamic app route prefetches (#2450)
- **Build:** handle dynamic requests in JS files with JSX (#1736)
- **Dev:** treat .js as JSX in the optimizeDeps scanner (#2434)
- **Config:** resolve and bundle extensionless .cjs config imports (#2435)
- **CSS:** preserve Sass partial asset URLs (#2338)
- **Link:** reuse full prefetch loading shells (#2332)
- **Dev:** seed Cloudflare Pages Router worker deps (#2430)
- **Cloudflare:** support Sentry request errors on Workers (#2425)
- use normalizePathSeparators in formatAppFilePath for Windows compatibility (#2426)
- **Routing:** use normalizePathSeparators(path.relative) instead of path.posix.relative (#2308)

### Performance

- **Build:** parallelize prerender across a pool of render processes (#2437)

### Contributors

- @hyf0
- @james-elicx
- @kushdab
- @NathanDrake2406
- @shulaoda
- @southpolesteve

## 0.2.0

Today's release includes a revamped `vinext init` command, moving the deploy command to `npx @vinext/cloudflare deploy`, more support for configuring vinext in your Vite config file, and a bunch of bug fixes.

When you run `vinext init` in a project, you will be prompted to choose a target (e.g. 'cloudflare' or 'node'), and all configuration for that target will be done as part of the init command. This replaces the need to run `vinext deploy` to setup a cloudflare project. Projects using `vinext deploy` should switch to `npx @vinext/cloudflare deploy` - the previous command will be removed in a future release, and they are functionally the same.

Cloudflare builds no longer need the custom worker file that used to be generated for applications. You can now point your wrangler config to target a vinext-managed fetch handler that takes care of the generic entry under-the-hood.

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "main": "vinext/server/fetch-handler",
}
```

When removing the custom worker, you can configure your image optimisation provider and prerendering config in your Vite config.

```ts
import vinext from "vinext";
import { imagesOptimizer } from "@vinext/cloudflare/images/images-optimizer";

vinext({
  images: { optimizer: imagesOptimizer() },
  // exclude the prerender config altogether if you do not need prerendering.
  prerender: {
    // only '*' is supported at the moment, more configurability will come in future releases.
    routes: "*",
  },
});
```

### Features

- **Build:** support prerender vite config (#2415)
- **Cloudflare:** add unified worker entry (#2416)
- **Cloudflare:** move deploy command to cloudflare package (#2405)
- **Init:** scaffold for cloudflare and node (#2279)
- **Images:** configure image optimization via vinext({ images }) adapter (#1873)

### Bug Fixes

#### App Router

- match generated params case-insensitively (#2351)
- honor basePath opt-out rewrites (#2362)
- preserve layouts across soft navigation (#2316)
- preserve primary parallel route slot (#2347)
- preserve named parallel slot state (#2246)
- avoid repeated hover prefetches (#2396)
- reuse committed client cache payloads (#2251)
- normalize trailing slash in implicit cache tags (#2390)
- scroll past existing hoisted styles (#2356)
- include page segment in flight state (#2359)
- discover nested leaf slot routes (#2350)
- restore intercepted history slots (#2363)
- preserve interception across middleware rewrites (#2342)
- honor global not found opt-in (#2340)
- replay prerendered preload headers (#2333)
- bind layout-only children defaults (#2335)
- scope static params across parallel routes (#2317)
- skip prefetches for bots (#2323)
- render templates with children only (#2322)
- align static dynamic params parity (#2321)
- avoid probing client references (#2313)
- match dynamic request analysis parity (#2253)

#### Build

- resolve framework-owned SWC helpers (#2357)
- keep dynamic third-party imports bare in published dist (#2395)
- align SSR CSS asset paths (#2291)

#### Pages

- pass req res to document initial props (#2402)
- expose parsed cookies on request objects (#2401)
- match optional catch-all prerender paths (#2238)

#### Pages Router

- retain prefetched SSG data (#2366)
- unify client asset bootstrap (#2378)
- split scanned file paths on forward slashes (#2297)

#### Misc

- **Init:** only detect pnpm approve-builds failures from pnpm-specific output (#2404)
- **Server:** restore client trace metadata parity (#2371)
- **CSS:** support namespace CSS Module imports (#2345)
- **Link:** start viewport prefetches immediately (#2229)
- **Router:** honor middleware app rewrites for page links (#2339)
- **Form:** match Next.js navigation parity (#2245)
- **Client:** isolate Pages Router module graph (#2380)
- **Image:** match App Router deploy parity (#2310)
- **Cache:** bypass unstable cache in draft mode (#2319)
- **CLI:** respect Vite dev server config (#2379)
- **Cache:** throw updateTag context errors synchronously (#2311)
- **Config:** match trailing-slash route sources (#2255)
- **Config:** match deprecation warning parity (#2252)
- **Middleware:** match Pages data request metadata (#2239)
- **Actions:** match root params execution phases (#2248)

### Performance

- **Metadata:** cache scanMetadataFiles to skip the redundant 2nd per-build app-tree walk (#2394)
- **Plugins:** skip dynamic-request AST parse for static-import-only modules — 5000-route build −21% (#2392)
- **Routing:** cache app-route-graph directory reads — 5000-route build −32% (#2389)

### Contributors

- @Boyeep
- @hyf0
- @james-elicx
- @MaxtuneLee
- @shulaoda

## 0.1.8

### Bug Fixes

#### App Router

- exclude dev overlay from production client bundle (#2284)
- match interception route precedence (#2231)
- preserve global error details (#2249)
- restore cache and parallel route parity (#2261)
- canonicalize initial history URL (#2250)

#### Misc

- **Build:** apply default server externals (#2257)
- **SSR:** ignore runtime renderer import in Vite (#2288)
- **Router:** ignore stale initial popstate with i18n (#2230)
- **Middleware:** run on missing build assets (#2242)
- **Headers:** strip internal dev request ID headers (#2260)
- **Pages Router:** allow server-only in API routes (#2234)
- **Config:** make vite-tsconfig-paths an optional peer (#2258)

### Performance

- **App Router:** skip speculative page probes for HTML renders (#2226)
- **Link:** omit Pages runtime in app-only builds (#2225)
- **Client:** omit unused server action client (#2222)
- **App:** omit unused PPR runtime (#2223)
- **App:** omit unused file metadata runtime (#2224)

### Contributors

- @hyoban
- @james-elicx
- @ponharu
- @southpolesteve
- @TheAlexLichter

## 0.1.7

### Bug Fixes

- **Image:** emit hoisted var for local image import binding to avoid TDZ (#2067)
- **Dynamic:** render ssr:false loading with pastDelay:true to match client (#1967) (#2064)
- **Actions:** dedupe Set-Cookie on no-JS non-redirect action responses (#1976) (#2063)
- **RSC:** only short-circuit well-known signal digests so real errors reach onRequestError (#2066)

### Performance

#### App

- omit unused server action runtime (#2206)
- omit unused metadata route runtime (#2196)
- omit unused middleware runtime (#2194)

#### Misc

- **Server:** skip duplicate App RSC vary merge (#2177)
- **Server:** reuse App SSR bfcache metadata (#2182)
- **Client:** preserve additional route-owned shims (#2205)
- **Dev:** externalize SSR React runtime (#2191)
- **App Router:** isolate action request detection (#2188)
- **Client:** preserve App Router route chunk boundaries (#2189)
- **OG:** use MagicString positional overwrites instead of repeated replaceAll (#2202)
- **Dev Server:** memoize the Pages SSR handler across dev requests (#2201)
- **Mdx:** gate the MDX transform handler behind a native id filter (#2200)

### Contributors

- @Divkix
- @NathanDrake2406
- @shulaoda
- @TheAlexLichter

## 0.1.6

### Bug Fixes

- **OG:** constrain inlined assets to trusted roots (#2172)
- **Router:** enhance navigation with `as` mask for URL handling (#2076)
- **Proxy:** match Next.js file conventions (#2155)
- **Prod Server:** send headers-only for HEAD in sendCompressed (#1980) (#2058)
- **RSC:** resolve the app-rsc-handler shim to a forward-slash id on Windows (#2165)
- **Init:** ignore vinext output directory (#2160)
- **App Router:** block dangerous RSC redirect URLs (#2154)
- **Fonts:** preload only requested google font subsets (#2152)
- **Server:** q-value-aware Accept-Encoding negotiation (#2047)
- **Image:** resolve aliased static imports (#2142)

### Performance

- **App Router:** defer layout, template and boundary modules to first request (#2145)
- **App Router:** defer prerender endpoint & file metadata runtimes (#2150)

### Contributors

- @Divkix
- @james-elicx
- @jillesme
- @MaxtuneLee
- @NathanDrake2406
- @shulaoda
- @TheAlexLichter

## 0.1.5

### Bug Fixes

- **Image:** preserve unoptimized remote URLs (#2139)
- **Image Imports:** normalize watchChange id so image cache invalidates on Windows (#2125)
- **Transforms:** emit sourcemaps from strip-server-exports and remove-console (#2124)
- **Middleware:** match middleware taint ids by forward-slash on Windows (#2088)
- **Build:** normalize canonicalized module ids to forward slashes on Windows (#2089)
- **CSS:** keep module hashes stable with url assets (#2114)
- **Middleware:** normalize trailing slash before matching (#2112)

### Performance

#### Dev

- skip JSX transform for compiled runtime (#2121)
- skip typeof window folding for prebundles (#2118)
- externalize App Router request handler (#2108)

#### Misc

- **App Router:** defer cache-only runtimes (#2126)
- **App Page Cache:** reuse HTML ISR key during regeneration (#2127)
- **App Page Cache:** reuse the ISR cache key on the stale-regeneration path (#2123)
- **Image Imports:** hoist image-extension regex to module scope (#2122)
- **SSR:** isolate open redirect detection (#2120)
- **Build:** rely on plugin hook filters (#2119)
- **App Router:** defer action and route-handler runtimes (#2079)
- **Cache:** isolate handler and request state (#2107)
- **Build:** filter compatibility transform hooks (#2103)

### Contributors

- @james-elicx
- @shulaoda
- @TheAlexLichter

## 0.1.4

### Bug Fixes

#### Pages

- emit canonical **NEXT_DATA** JSON (#2043)
- re-enter filesystem routes after rewrites (#2041)
- apply Document renderPage enhancers (#2034)
- interpolate same-segment rewrite params (#2030)
- honor basePath in dev module loaders (#2033)
- route hybrid form data requests (#2029)
- preserve rewritten URLs during navigation (#2028)

#### Misc

- **Build:** preserve lazy RSC framework chunks (#2074)
- **Middleware:** fail closed for unsafe matchers (#2078)
- **Build:** strip server-side Pages data export transforms from client (#2055)
- **Fonts:** detect trailing comma past comments when injecting font options (#2051)
- **Csp:** match script-src-elem/attr when extracting script nonce (#2049)
- **Script:** register src beforeInteractive scripts and mark hoisted output (#2019)
- **i18n:** match NEXT_LOCALE cookie case-insensitively (#2050)
- **Metadata:** gate twitter app and player tags on card type (#2053)
- **Config:** support tsconfig extends array form (#2054)
- **Navigation:** promote OperationToken to the eligibility authority (#2009)
- **App Router:** preserve dynamic interception source routes (#2042)
- **Image:** emit static imports as managed assets (#2040)
- **Middleware:** classify Pages data requests by URL (#2039)
- **Pages Router:** cancel deduped GSSP data waits (#2038)
- **Router:** re-enter filesystem routes after rewrites (#2032)
- **Actions:** return body-limit errors without closing responses (#2026)
- **Router:** render slots beside grouped children (#2022)
- **App Router:** settle superseded link navigations (#2025)
- **Prerender:** deduplicate generateStaticParams entries (#2031)

### Performance

- **RSC:** prebundle static renderer entry (#2077)
- **Dev:** prune NODE_ENV during dependency optimization (#2075)

### Contributors

- @Divkix
- @james-elicx
- @MaxtuneLee
- @NathanDrake2406
- @TheAlexLichter
- @Xplod13

## 0.1.3

### Bug Fixes

#### App Router

- align router autoscroll with Next (#2004)
- recover SSR shell render errors via **next_error** document (#1908)
- preserve front redirects through fallback route handlers (#2000)
- expose active source page on window.next (#1995)
- fold typeof window before resolution (#1956)
- support extensionless variable imports (#1958)
- preserve page notFound precedence during metadata failure (#1957)

#### Deploy

- preserve app module identity with deployment ids (#2005)
- prevent Windows shell injection (#1946)
- improve deployment id parity (#1949)

#### Pages

- preserve app props for GSSP requests (#1996)
- preserve module identity with deployment ids (#2012)
- harden cookie parsing (#1947)

#### Pages Router

- pass rewrite URL to edge API requests (#1998)
- block fallback shell for crawler UAs on prerender (#1543) (#1663)
- restore scroll across reload history traversal (#1905)

#### Router

- honor hybrid pages route priority (#1997)
- share Pages Router context across chunks (#2010)
- restore pages scroll traversal state (#1999)
- hard navigate Pages links to App routes (#1960)

#### Shims

- guard AsyncLocalStorage construction for browser bundles (#2020)
- add useUntrackedPathname hook for error boundary parity (#1933)
- match next/error RSC diagnostic (#1939)

#### Misc

- **Image:** allow any quality 1-100 when images.qualities is unset (#2023)
- **Server:** strip HTTP/2 pseudo-headers before building Headers (#2021)
- **Prerender:** surface thrown generateStaticParams/getStaticPaths errors (#2017)
- **Routing:** re-encode trailing-slash Location for non-Latin-1 paths (#2011)
- **PPR:** gate fallback shells until request-time resume is supported (#1716)
- **Build:** honour experimental.lightningCssFeatures include/exclude (#1498) (#1664)
- **Image:** prevent optimizer cache-key amplification (#1944)
- **Actions:** bound Flight payload graph validation (#1942)
- **Link:** preserve basePath hash navigation (#1952)
- **Headers:** prioritize config cache headers for metadata assets (#1953)
- **Config:** share CommonJS module fallback (#1990)
- **Config:** honor resolve extensions and improve webpack config processing (#1959)
- **CSS:** load local CommonJS PostCSS plugins (#1961)
- **Cache:** honor fetch opt-outs and force-dynamic revalidate parity (#1907)

### Performance

- skip unnecessary import parsing (#1991)
- cache fs probes and precompute route sort keys in scan/deploy paths (#1930)

### Contributors

- @Divkix
- @james-elicx
- @JaredStowell
- @NathanDrake2406
- @Xplod13

## 0.1.2

### Bug Fixes

#### App Router

- include parallel slot params in useParams (#1904)
- preserve unstable_catchError boundaries (#1906)
- suppress redirect console errors in production onCaughtError (root-layout-redirect) (#1878)
- preload next/dynamic chunks with CSP nonce (#1594)
- extend OTel tracer provider for Cache Component span context (#1868)
- return HTTP 200 when notFound() is thrown from generateMetadata (#1864)
- discover parallel-slot pages inside route groups for catch-all + parallel-routes-group (#1865)

#### Pages Router

- support stream proxying in API routes (#1902)
- set x-nextjs-deployment-id on SSG \_next/data responses (#1863)
- buffer SSR response for crawler/bot User-Agents (#1876)
- hard-navigate to App Router destinations from Pages Router links (#1879)
- bridge deprecated Router.on<Event> property callbacks (#1869)

#### Misc

- **Router:** support experimental gesture push (#1909)
- **Prod Server:** stop double-evaluating the server bundle when chunks import the entry back (#1924)
- **Trailing Slash:** canonical url trailing slash support (#1888)
- **Edge Wasm:** handle `*.wasm?module` imports in non-Cloudflare builds (#1877)
- **Config:** define cache components flag as boolean (#1903)
- **Scss:** preprocess SCSS CSS-module composes deps via SassAwareFileSystemLoader (#1882)
- **Routing:** normalize route root to forward slashes, drop downstream path workarounds (#1896)
- **Middleware:** clear nextUrl.basePath for absolute paths outside basePath (part of #1830) (#1872)
- **Cloudflare:** update cache adapter jsdoc and examples (#1898)
- **Fonts:** normalize shims dir so shim-skip guards match on Windows (#1885)
- **Check:** normalize scanned file paths to forward slashes on Windows (#1887)
- **Shims:** use path.posix.join in resolveShimModulePath for Windows (#1886)
- **Scss:** resolve tilde (~) imports from node_modules and project root (#1881)
- **Build:** define process.env.NEXT_RUNTIME for server bundles (#1880)
- **Build:** inline ../-relative font assets in OG routes (#1866)
- **Use Cache:** pass soft tags to cache lookup so revalidatePath invalidates use-cache entries in route handlers (#1867)

### Performance

- **Server:** eliminate redundant per-request parsing in the request pipeline (#1929)
- **Server:** hoist per-request regex compilation out of SSR streaming and shim hot paths (#1915)

### Contributors

- @Divkix
- @james-elicx
- @jgeurts
- @MaxtuneLee
- @NathanDrake2406
- @shulaoda

## 0.1.1

### Bug Fixes

#### App Router

- match Pages navigation params in hybrid builds (#1741)
- include route pattern in repeated-slash Link warning (#1554) (#1855)
- scroll to top with hoisted children and loading.js (#1368) (#1857)
- resolve explicit parallel slot with no page (#1535) (#1852)
- propagate "use cache" tags to route-handler ISR entries (#1453) (#1848)
- resolve query-only Link href against current path (#1540) (#1844)
- render built-in fallback when global-error.tsx throws (#1548) (#1837)
- clear useLinkStatus pending after interrupted navigation (#1527) (#1839)
- respect reactMaxHeadersLength for preload Link header (#1552) (#1841)
- preserve \_rsc query across redirects (#1529) (#1838)
- apply trailingSlash to route handler request URL (#1827) (#1835)
- restore scroll snapshots on back (#1743)
- isolate page CSS chunks in production (#1738)

#### Build

- correct CSS ordering for global-not-found (#1549) (#1858)
- exclude Vite build manifests from Cloudflare asset uploads (#1850)
- don't crash on benign floating asset-import errors (#1510) (#1846)
- expand require.context into import.meta.glob map (#1501) (#1836)
- don't path-resolve bare specifier aliases for esmExternals (#1507) (#1843)
- don't crash build when a PostCSS string plugin can't be resolved (#1509) (#1840)

#### Misc

- **Pages Router:** pass revalidateReason "on-demand" to gsp/gssp (#1462) (#1856)
- **Actions:** return 404 for MPA action on app with no server actions (#1340) (#1853)
- **Routing:** propagate middleware draft cookie to pages/api fallback (#1520) (#1845)
- **Actions:** enforce serverActions.bodySizeLimit on fetch actions (#1828) (#1834)
- support sibling-style interception routes (#1804)

### Contributors

- @Divkix
- @james-elicx
- @NathanDrake2406

## 0.1.0

Today's release contains several app router bundling improvements like code splitting and lazy loading for faster cold starts, and minification by default for smaller bundles. Several CLI crashes were fixed for large projects, and more Next.js parity gaps were addressed.

Vinext now supports additional configuration for caching -- the Vite plugin supports a cache object, where adapters for a data cache and a cdn cache can be supplied. The cdn adapter is intended to be used for route-level caching, while the data adapter is used for everything else, and is used for route caching in the absence of a cdn adapter. This is intended to replace manual setup in the Worker.

```ts
import vinext from "vinext";
import { kvDataAdapter } from "@vinext/cloudflare/cache/kv-data-adapter";

vinext({
  cache: { data: kvDataAdapter() },
});
```

### Features

#### Cache

- extract Cloudflare cache adapters into @vinext/cloudflare (#1748)
- configure cache adapters from vite plugin config (#1733)
- split CDN and data cache adapters; add Cloudflare edge adapter (#1693)

#### Misc

- **Deploy:** honor Worker-entry cache setters for ISR deploys (#1821)
- **PPR:** add PPR fallback-shell render lifecycle tests (#1715)
- **Release:** commit-driven auto-generated changesets (#1753)
- improve dev error overlay source frames (#1746)
- **Skip:** omit proven static layouts from RSC transport (#1437)
- **PPR:** add encodePrerenderRouteParams and match kind exact payload tests (#1714)
- **Skip:** plumb client reuse manifests through the app request path (#1717)
- **App Router:** support useRouter bfcacheId semantics (#1588)

### Bug Fixes

#### App Router

- preserve recent segment state with Activity BFCache (#1739)
- hard navigate streamed redirects (#1742)
- refetch same-page search navigations (#1744)
- match streaming metadata error responses (#1794)
- track searchParams access for static bailout (#1788)
- honor per-response dynamic stale times on the client (#1712)
- ensure streamed SSR body ends with </body></html> (#1532) (#1624)
- emit per-page dynamic stale time metadata (#1711)
- prerender cacheComponents root-param fallback shells (#1702)

#### Build

- share one RSC compatibility ID across all plugin instances (#1814)
- write BUILD_ID via writeBundle so App Router builds emit it (#1810)
- bundle @vinext/cloudflare into vinext to break dependency cycle (#1797)
- emit Next client runtime manifests (#1735)

#### Pages Router

- collapse doubled basePath in client asset URLs (#1730)
- make req async-iterable for bodyParser: false (#1479) (#1678)
- run instrumentation-client.ts before hydration (#1474) (#1671)
- cancel in-flight nav on gSSP/gSP data redirect (#1465) (#1691)

#### Misc

- **Check:** only flag config options used as property keys (#1778)
- **Image:** scan image imports via AST instead of regex (#1779)
- **Image Imports:** normalize meta specifier separators on Windows (#1791)
- **Font:** resolve next/font/local paths inside node_modules packages (#1780)
- **Check:** prevent regex stack overflow / hang on very large files (#1776)
- **Form:** DISALLOWED_FORM_PROPS stripping, file input warning, viewport prefetch, pages-router E2E (#1752)
- **Middleware Runtime:** normalize trailing slash on plain-URL redirect locations (#1750)
- **Routing:** correct (.) interception target for nested slot subdirectories (#1751)
- **OG:** lazy-load @vercel/og to keep it out of the main worker entry (#1774)
- **Config:** avoid duplicate CJS global shims (#1771)
- **Deploy:** respect --env flag when invoking build (#1694)
- **Pages:** render custom errors for notFound results (#1737)
- client HMR dev overlay recovery (#1758)
- **Server:** define CJS path globals in bundled modules (#1740)
- **Link:** full-prefetch dynamic routes without loading shells (#1734)
- **Skip:** centralize final static-layout skip rejection (#1722)
- dev overlay browser sourcemap stacks (#1731)
- **i18n:** make locale sticky across client navigations (#1407)
- **Cache:** attach path tags to prerender-seeded entries so revalidatePath invalidates them (#1486) (#1688)
- **CSS:** preserve distinct media filenames for CSS url() assets (#1725)
- **Metadata:** omit unused parent arg for cached generateMetadata (#1719)

### Performance

- **OG:** dedupe resvg/yoga wasm in server bundle (#1801)
- **Router:** lazy-load App Router page and route-handler modules (#1781)
- **Build:** minify server build environments by default (#1777)
- **Utils:** skip path separator replace on POSIX (#1766)

### Contributors

- @aicayzer
- @Divkix
- @hyoban
- @james-elicx
- @manNomi
- @NathanDrake2406
- @shulaoda

## 0.0.55

### New Features

- Added experimental `appShells` configuration option with validation support
- Added support for Sparkle experimental flags: `varyParams`, `optimisticRouting`, and `cachedNavigations`
- Added layout safety observation foundations for improved skip optimization
- Added static layout reuse proof model for better performance analysis

### Bug Fixes

- Fixed app router navigation to better align with Next.js behavior
- Fixed Pages Router to properly run `_document.getInitialProps` with renderPage enhancers
- Fixed Head component to preserve charset and viewport defaults during client hydration
- Fixed Pages Router to deduplicate in-flight `_next/data` fetches by URL to prevent redundant requests
- Fixed Head component to match Next.js charset/viewport ordering and properly merge `_document.getInitialProps` head elements
- Fixed TypeScript `next.config` loading to keep packages externalized
- Fixed TypeScript config resolution to properly handle `baseUrl` imports from `tsconfig.json`
- Fixed server-only imports to work correctly from 'use server' modules
- Fixed fnv1a64 hash function to produce consistent fixed-width output
- Fixed App Router to preserve forwarded action redirect wrappers
- Fixed App Router to reuse pending prefetched RSC payloads for better performance
- Fixed App Router to preserve middleware headers on metadata routes
- Fixed Pages Router to preserve `import.meta.url` source paths
- Fixed server-only imports to be properly rejected from client-reachable modules

### Performance

- Improved memory management with bounded default cache size and LRU eviction
- Enhanced ISR cache key generation to include i18n context for better cache accuracy

### Internal / Chores

- Updated `@vitejs/plugin-rsc` dependency to version 0.5.27
- Added regression test for parallel slot page-over-default priority

### Contributors

@NathanDrake2406
@james-elicx
@southpolesteve
@Divkix

## 0.0.54

### New Features

- Added support for inline CSS parity in App Router
- Implemented `compiler.define` and `compiler.defineServer` configuration options
- Added `compiler.removeConsole` build option to strip console statements

### Bug Fixes

#### App Router

- Fixed static-sibling info inclusion in SSR responses
- Fixed caching for pages with `revalidate=Infinity` or `revalidate=false`
- Fixed module-only Vite reference errors now properly treated as action-not-found
- Fixed `forbidden()` and `unauthorized()` to properly escalate past intermediate layouts
- Fixed client prefetch cache to honor `experimental.staleTimes` configuration
- Fixed routing to treat `@children` as transparent so explicit pages win over catchalls
- Fixed action Set-Cookie header deduplication by name
- Fixed `icons.other` metadata to accept single descriptor format
- Fixed `draftMode()` reads inside cache scopes
- Fixed cookie and header propagation from server actions without JavaScript
- Fixed global-not-found chunk isolation to prevent CSS cascade issues
- Fixed `unstable_rootParams` propagation to actions and route handlers
- Fixed spacing in streamed error meta tags
- Fixed autoscroll preservation across page refreshes
- Fixed `updateTag` to throw proper error when called outside Server Actions
- Fixed source identity preservation for intercepted renders
- Fixed default autoscroll page target behavior

#### Pages Router

- Fixed `Document.getInitialProps` invocation so document props reach SSR
- Fixed app route detection during prefetch operations
- Fixed custom `pages/500` rendering on SSR errors
- Fixed non-serializable `getStaticProps`/`getServerSideProps` error handling
- Fixed page script emission with defer attribute in `<head>` by default
- Fixed `useParams` snapshot stabilization for SSR
- Fixed static page responses to return 405 with proper `Allow` header for invalid methods
- Fixed 404 responses for invalid `_next/static` requests in worker deployment

#### General

- Fixed Next.js script stylesheets to emit proper `<link rel="stylesheet">` tags
- Fixed `unstable_retry` to throw proper Pages Router parity error
- Fixed webpack loader side effects to apply `process.env` mutations
- Fixed build process to inline `process.env.NEXT_DEPLOYMENT_ID` for client and worker bundles
- Fixed OpenTelemetry to inject `experimental.clientTraceMetadata` into SSR head
- Fixed build to forward `pageExtensions` to Vite resolve extensions
- Fixed middleware to stop merging original query into rewrite targets
- Fixed Link component `href`/`onClick` forwarding in `legacyBehavior` mode
- Fixed React DOM prop name translation to HTML attributes in hoisted scripts
- Fixed route handler Set-Cookie default `Path=/` when merging mutable cookies
- Fixed routing precedence when both `pages/_foo.tsx` and `app/` directory exist
- Fixed development favicon.ico handling to avoid expensive 404 renders

### Performance

- Moved `normalizePathSeparators` utility to shared path utils
- Reused `normalizePathSeparators` for static file cache path handling

### Internal / Chores

- Added comprehensive test coverage for Link component onClick/preventDefault behavior
- Added regression tests for API route dispatch with middleware
- Added trailing slash enforcement tests for App Router
- Added regression tests for URL-encoded CSS paths
- Added shallow Router.push redirect bypass tests
- Added edge runtime and OG image API route tests
- Added metadata regression test for dynamic icon hrefs
- Added Link component OnNavigate fixture tests
- Added form action regression tests
- Added various other regression and edge case test coverage

### Contributors

@Divkix
@NathanDrake2406
@james-elicx
@manNomi
@shulaoda

## 0.0.53

### New Features

- Added support for `nextConfig.instrumentationClientInject` configuration option
- Pages Router now consumes `_next/data` JSON endpoint from the client, improving data fetching behavior

### Bug Fixes

#### Security Fixes

- Fixed bodyParser configuration to be properly honored in Pages API routes
- Fixed `x-forwarded-proto` header handling in Edge API runtime when `trustProxy` is disabled
- Bounded cache key cardinality for `x-vinext-mounted-slots` to prevent potential issues
- Kept draft mode secrets out of client-side defines to prevent exposure

#### App Router

- Fixed RSC navigation scroll targeting to align with Next.js behavior
- Fixed prerender parameter encoding to be properly preserved
- Fixed dynamic route parameter key ordering to match expected behavior
- Fixed history index preservation when external state writes occur
- Fixed metadata file exports for static App Router builds
- Fixed metadata streaming for non-HTML bot requests
- Fixed Edge runtime header application across all App Router response paths
- Fixed Vary header emission on Edge RSC route responses
- Fixed 307 status code preservation on document loads during prerender
- Fixed router.prefetch to properly throw errors on invalid URLs
- Fixed inline beforeInteractive script hoisting above resource hints

#### Pages Router

- Fixed basePath error route rendering when masked
- Fixed `revalidateReason` parameter passing to `getStaticProps` and improved default Cache-Control headers
- Fixed Promise-shaped `getServerSideProps` props to be properly awaited
- Fixed dangerous URI scheme detection to throw errors synchronously
- Fixed query string preservation in Link component and router.push calls
- Fixed default Cache-Control headers on `getServerSideProps` responses
- Fixed router push/replace methods to properly return Promise<boolean>
- Fixed head element attributes to use `data-next-head` instead of `data-vinext-head`

#### Other Fixes

- Fixed 404 page default copy to match Next.js exactly
- Fixed image optimization to emit proper `/_next/image` URLs
- Fixed server action redirects to properly resolve relative URLs
- Fixed Pages Router middleware redirect handling
- Fixed static file cache path normalization on Windows
- Fixed cache request data to be properly marked as private
- Fixed relative URL error handling in NextRequest to throw canonical errors
- Fixed font binding family preservation for local fonts
- Fixed stale build output cleanup before rebuilds
- Added warning when legacy middleware filename is detected
- Added warning for repeated forward slashes in Link href props

### Contributors

@james-elicx
@NathanDrake2406
@Divkix
@jgeurts
@manNomi
@shulaoda
@ikxin

## 0.0.52

### New Features

- Added native App Router route type generation via CLI
- Introduced cache reuse proof system for static layout artifacts with cross-checks
- Implemented `_next/data` JSON endpoint for Pages Router
- Added support for `onNavigate` prop in Next.js Link components
- Exposed `window.next.router` on hydration in Pages Router
- Added experimental `appShells` configuration plumbing
- Added disabled ClientReuseManifest protocol support

### Bug Fixes

#### Router & Navigation

- Fixed route hybrid pages API fallbacks to properly route through pages entry
- Fixed deployment fallback hard navigations in App Router
- Preserved default locale for unprefixed root links
- Fixed parameter isolation for root-params in prerendering and SSR
- Normalized trailing slash behavior for routing parity
- Fixed route priority preservation on middleware rewrite target resolution
- Rendered optimistic loading shells for dynamic App Router navigation
- Rendered loading shell for unlisted `fallback: true` paths in Pages Router

#### Internationalization (i18n)

- Normalized default-locale paths before route matching
- Stripped locale prefix for API routes
- Honored `locale: false` setting on rewrites/redirects with proper default-locale redirect
- Preserved i18n client root navigation in Pages Router

#### Middleware

- Allowed server-only imports in middleware
- Preserved query parameters on rewrite
- Fixed redirect protocol with relative Location and x-nextjs-redirect headers

#### App Router

- Parsed interception route markers in route scanner
- Resolved nested slot pages over default.tsx in parallel routes
- Emitted metadata from parallel route slots
- Prerendered layout static params
- Returned 404 + x-nextjs-action-not-found for missing actions

#### Pages Router

- Honored `shallow` prop on next/link
- Avoided getServerSideProps identifier collision during build
- Wrapped edge API requests in NextRequest with bare runtime export support
- Guarded navigation shim against SSR
- Executed edge API routes with Fetch Request

#### Caching & Performance

- Preserved Next.js cache headers for prerendered app pages
- Wired next/after to Workers ctx.waitUntil in deploy mode

#### Assets & Styling

- Set default assetsDir to `_next/static` for Next.js parity
- Supported data URL composes in CSS modules

#### Configuration & Base Path

- Enforced trailing slash configuration in routing and middleware redirects
- Enforced base path scoping on rewrites/redirects/routes
- Applied basePath and route via Pages Router for form soft navigation
- Added deprecation warning for experimental.rootParams

#### Metadata & URLs

- Matched Next.js metadata image route behavior
- Fixed usePathname to return canonical URL after middleware rewrite
- Warned on blocked javascript: URL navigation
- Passed `params: null` instead of `{}` for non-dynamic routes

#### Error Handling & Flight

- Matched Next.js default error page UI
- Returned flight payload (200) for RSC navigations on redirects
- Awaited top-level await module imports

### Performance

- Pre-installed compatible React in deploy harness for faster e2e tests

### Internal / Chores

- Migrated font-google tests from fetch hijacking to MSW
- Introduced MSW infrastructure for testing
- Extracted Playwright cache plumbing into composite action
- Split e2e compatibility testing by App Router vs Pages Router
- Refactored navigation runtime topology

### Contributors

@Divkix
@JamesbbBriz
@NathanDrake2406
@james-elicx
@lyzno1

## 0.0.51

### New Features

- Implemented assetPrefix config with full Next.js semantics (path-prefix and absolute-URL forms, basePath fallback)
- Added App Router support for app/global-not-found.tsx (Next.js 16 parity)
- Added dev server lock file to prevent concurrent dev sessions
- Added manifest-backed interception topology to the App Router
- Planned App Router navigation from RouteManifest topology
- Promoted intercepted route preservation through the navigation planner
- Recorded App Router render observations in the caching layer
- Classified private and dynamic render downgrades in the cache
- Added static layout proof and variant budget guardrails to the cache
- Added support for declared artifact compatibility sets
- Added /compatibility page backed by D1 + deploy-suite ingest

### Bug Fixes

- Matched Next dynamic route semantics for metadata routes
- Applied ancestor templates to title defaults in metadata
- Threaded basePath through metadata, manifest, and redirects
- Emitted streamed redirect and not-found meta tags
- Rendered progressive action not-found HTML on the server
- Threw a typed error for unrecognized server actions
- Modeled RSC redirect and traversal lifecycle
- Hard-navigated stale RSC build payloads
- Hydrated initial root in a transition
- Kept refresh transitions pending until completion
- Refreshed after discarded revalidating actions
- Skipped RSC navigation for hash-only history traversal
- Tracked hash-only traversal metadata
- Guarded stale popstate scroll restoration
- Preserved history metadata for external state updates
- Promoted default slot persistence through route state
- Forwarded searchParams correctly in probePage()
- Matched Next.js RSC Content-Type and 404 plain-text body
- Added x-action-forwarded guard to prevent server action forwarding loops
- Surfaced invalid dynamic usage errors via Flight in dev
- Populated useParams/useSearchParams under the Pages Router
- Included \_app module assets in served page HTML
- Shared pages useRouter state through context
- Derived shallow dynamic params from the URL
- Kept next/router import free of popstate side effects
- Supported string paths and missing params in getStaticPaths
- Decoded hash scroll targets
- Threw when App Router context is missing during navigation
- Supported prefetch invalidation callbacks
- Gated intercept matching on Next-URL source pattern
- Aligned visible and intent prefetching for next/link
- Normalised next/link href for trailingSlash config
- Preserved native URI scheme navigation (mailto:, tel:, etc.) in next/link
- Preserved native download clicks in next/link
- Preserved unsafe href click handlers in next/link
- Cleared blur placeholder after image load
- Emitted preload hints for priority images
- Preserved fill positioning for remote images
- Preserved inline styles on remote images
- Excluded ipaddr.js from SSR dep optimizer
- Preloaded <script> sources during SSR via ReactDOM.preload
- Honored async={false} for client scripts
- Deduped concurrent same-src script loads
- Treated draftMode() as non-dynamic; mark dynamic only on enable()/disable()
- Added unstable_catchError, unstable_rethrow, unstable_isUnrecognizedActionError shims
- Matched Next.js font result style semantics
- Attached inner "use cache" call site as cause of nested-dynamic error
- Preserved binary inlined Flight chunks
- Preserved exported client reference subpaths
- Allowed JSX in .js client modules inside node_modules
- Pinned cssTarget so esbuild preserves max-width media-query syntax
- Emitted SSR CSS assets referenced by SSR entry
- Passed sassOptions from next.config to the Vite preprocessor
- Recognized next.config.mts and interop CJS imports in the config loader
- Loaded CJS next.config.js under "type": "module"
- Provided CJS globals when loading next.config.ts
- Parsed route exports with the OXC AST in build report
- Exposed AsyncLocalStorage as a global in the edge runtime
- Cleared browser globals before SSR user modules
- Fixed next build failure for the app-router-playground example

### Internal / Chores

- Updated @vitejs/plugin-rsc to 0.5.26
- Bumped Node to 24 in CI for native URLPattern support
- Cached WebKit apt archives and skipped browser install on cache hit
- Added test-path filter input to nextjs-deploy CI
- Defaulted deploy-suite CI to all suites and disabled test retries
- Added basic vinext site
- Updated oxc editor settings
- Added next-env.d.ts to .gitignore
- Clarified middleware.ts deprecation warning is non-fatal
- Deduped push/replace logic in next/router shim
- Consolidated edge globals into installEdgeGlobals() helper
- Shared interception matched-url validation in the router
- Extracted shared static-paths normalization in prerender
- Added regression coverage for next.config runtime value shapes
- Added regression tests for issue #1196 (catch-all route params with basePath + rewrites + middleware)
- Sequenced link.js and importActual to fix link-navigation flake
- Extracted CJS→ESM converter to standalone deploy-suite script
- Handled **dirname, **filename, and require.resolve in CJS→ESM converter
- Injected jiti when deploy-suite test apps use TypeScript config files
- Applied tsconfig.compilerOptions.paths when loading next.config.ts in deploy-suite
- Handled missing optional deps in deploy-suite test fixture configs
- Bumped pinned sass below ^1.70.0 for Vite 8 in deploy-suite
- Created .next/trace before build to avoid ENOENT noise on build failure
- Used correct workers.dev URL for compat ingest

### Contributors

- @james-elicx
- @NathanDrake2406
- @Divkix
- @GHX5T-SOL

## 0.0.50

### New Features

- Added `window.next` global for better Next.js compatibility
- Implemented `next/cache` stable `io` export (deprecated `unstable_io`)
- Added `useReportWebVitals` hook support
- Added support for `images.dangerouslyAllowLocalIP` configuration to reject private IP addresses
- Enabled JSX syntax in plain `.js` files for Next.js compatibility
- Added `waitForAllReady` support for prerender/ISR parity

### Bug Fixes

- Fixed missing runtime default export in `next/app` shims
- Added `withRouter` HOC to `next/router` shims
- Added `unstable_cacheLife` and `unstable_cacheTag` to `next/cache` shims
- Added placeholder `bfcacheId` to `useRouter` hook
- Fixed client reference loading issues
- Fixed auto prefetch fetching dynamic app routes
- Fixed dangerous HTML preservation during client sync in head component
- Fixed app router prefetch scheduling alignment
- Fixed redirect digest handling and loading.tsx rendering during cross-route navigation
- Fixed UI preservation during action refresh
- Fixed form state preservation after hydration with `useActionState`
- Fixed noSSR initial delay state preservation in dynamic components
- Fixed redirect type context preservation
- Fixed draft mode status to be live in headers
- Fixed basePath hash-only page navigation handling
- Fixed config headers preservation on middleware redirects
- Fixed progressive RSC stream truncation errors
- Fixed Next.js dynamic component overload forms acceptance
- Fixed filesystem routes preservation before afterFiles rewrites
- Fixed incomplete loading props in dynamic components
- Fixed RSC vary headers appending in finalizer
- Fixed request API promise identity reuse
- Fixed private IP rejection support in image optimization
- Fixed Suspense fallback streaming during draft mode in App Router
- Fixed identical render fetch deduplication
- Fixed link navigation scheduling as transitions
- Fixed cache key scoping by deployment id
- Fixed non-ASCII character encoding in cache tags
- Fixed action revalidation header emission
- Fixed middleware header preservation on cached pages
- Fixed Windows shell execution for execFileSync calls
- Fixed middleware request body isolation
- Fixed indefinite app page cache entry reading
- Fixed credentials preservation for external override rewrites
- Fixed app page cache bypass in draft mode
- Fixed RSC action notFound HTTP fallback status
- Fixed route group error boundary handling
- Fixed repeated hard-navigation loop prevention
- Fixed NextResponse.next status preservation

### Performance

- Improved prerender performance by reusing embedded RSC payload

### Internal / Chores

- Added Next.js deploy suite harness for testing
- Promoted mounted parallel slot preservation
- Promoted segment reset semantics
- Promoted same-layout ancestor persistence
- Added root-boundary navigation decision planning
- Exposed RouteManifest semantic facts and segment boundary information
- Enabled stricter promise and error linting rules
- Upgraded pnpm from v10 to v11 with frozen lockfile enabled
- Hardened ecosystem fixture startup for testing
- Extracted internal HTTP header names into shared constants

### Contributors

@james-elicx
@hyoban
@NathanDrake2406
@manNomi
@fengmk2
@arpitjain099
@Yoinky3000
@Deepam02
@Divkix
@evil1morty

## 0.0.49

### Bug Fixes

- Fixed route parameter resolution to correctly prioritize Pages Router route params over query parameters with the same key
- Updated React Server Components initialization to align with React 19.2.6 compatibility requirements

### Contributors

@southpolesteve

## 0.0.48

### New Features

- Added concurrency control flag for prerendering operations
- Added route graph manifest read model for better routing introspection
- Added artifact compatibility metadata for App Router deployments
- Added navigation trace reason-code system for debugging client-side routing
- Added semantic route graph identifiers for improved routing analysis
- Added visible commit version tracking for browser state management
- Added disabled cache proof model for server-side caching scenarios
- Server startup logging is now displayed during prerendering

### Bug Fixes

- Fixed ISR app cache regeneration to be variant-safe, preventing cache inconsistencies
- Fixed SSR external module handling (`ssr.external: true`) in App Router configurations
- Fixed middleware execution by properly stripping internal headers
- Fixed route refresh and traversal outcomes with proper gating logic
- Fixed `generateStaticParams` validation errors to propagate correctly
- Fixed server action argument decoding with proper size limits
- Fixed App RSC route-match path canonicalization
- Fixed stale server action commits from being processed
- Fixed Windows deployment issues with wrangler .CMD shim resolution
- Fixed parallel slot route rendering for layout-only configurations
- Fixed dynamic segment name parsing to accept any non-`]` characters (Next.js parity)
- Fixed metadata merge behavior and Twitter card inheritance to match Next.js
- Fixed nested parallel slot sub-route discovery from layout-only parents
- Fixed `redirect()` and `notFound()` handling under `loading.tsx` components
- Fixed well-known property protection in thenable params implementation
- Fixed URL parameter decoding using `decodeURIComponent`
- Fixed invalid HTTP method handling in App route handlers (now returns 400)
- Fixed RSC cache-busting parameter validation
- Fixed `revalidate = false` support for App route segment configuration
- Fixed non-standard robots directive support via `other` field
- Fixed `generateStaticParams` error handling to catch errors per-source rather than per-loop
- Fixed internal Next.js header filtering from inbound requests

### Performance

- Improved ISR performance by caching misses from streamed renders
- Optimized client reference preloads by coalescing multiple requests

### Internal / Chores

- Updated Next.js dependency version
- Updated React dependency version
- Extensive internal refactoring to dedupe common patterns and utilities across the codebase
- Removed unused deprecated exports from shims
- Enhanced test coverage for App Router navigation lifecycle and root-layout behavior

### Contributors

@NathanDrake2406
@james-elicx
@jgeurts
@piffie

## 0.0.47

### New Features

- Added React-based runtime error overlay for better development experience

### Bug Fixes

- Fixed layout segment configuration not being properly applied to pages in App Router
- Fixed routing issues where inherited slot parameters were incorrectly matched against request URL instead of route path
- Fixed parallel slots not being properly mirrored to descendant sub-pages
- Fixed CLI validation to properly reject missing or malformed `--port` and `--hostname` values
- Fixed Google Fonts to be self-hosted in development mode instead of making external requests
- Fixed hydration errors in `next/image` component by adding proper error replay handling
- Fixed navigation to properly fall back to hard navigation when render errors tear down the component tree
- Fixed HMR to trigger full page reload when render errors destroy the browser root
- Fixed HMR timing issues by ensuring router state is ready before dispatching RSC updates
- Fixed ISR to properly honor route expiration ceilings

### Performance

- Moved private Next.js instrumentation client out of Vite's dependency optimization for faster dev builds

### Internal / Chores

- Refactored App RSC request lifecycle into typed handler for better maintainability
- Extracted response finalization logic into dedicated server module
- Extracted request normalization into separate typed server module
- Refactored browser navigation lifecycle controller for better separation of concerns
- Extracted page element building logic into typed helper modules
- Extracted app fallback renderer factory for better code organization
- Moved instrumentation lazy initialization to dedicated server module
- Extracted App Router route graph builder into separate module
- Moved route classification injection behind typed planner interface
- Added code review guidelines for AI agent
- Updated project README
- Added test coverage reporting for integration tests
- Removed obsolete code assertion tests and snapshots
- Fixed various linting issues

### Contributors

@NathanDrake2406
@james-elicx
@Divkix

## 0.0.46

### New Features

- Added support for file metadata routes in App Router head output
- Added `unstable_io` shim for `next/cache` to handle asynchronous operations during prerendering
- Added `next/offline` shim with `useOffline()` hook
- Added `next/root-params` shim for accessing root-level parameters
- Added `ForbiddenBoundary` and `UnauthorizedBoundary` components for HTTP access fallback recovery

### Bug Fixes

- Fixed `next/image` component to only fire `onError` callback once per source per mount
- Fixed App Router to avoid unnecessary reloads when colocated files change during development
- Fixed import paths by replacing relative shim imports with bare specifier `vinext/shims/X`
- Fixed stream error handling in ISR cache to prevent incomplete data by re-throwing errors in pumpReader
- Fixed error boundaries in App Router to properly preserve falsy thrown values
- Fixed `unstable_io()` to no longer return hanging promises during prerendering
- Fixed support for `enablePrerenderSourceMaps` config (defaults to true)
- Fixed support for `experimental.outputHashSalt` config and `NEXT_HASH_SALT` environment variable
- Fixed client-side navigation errors to properly forward invalid dynamic usage errors in development
- Fixed draft mode cookie attributes to align with Next.js behavior
- Fixed optional catch-all route parameters to omit empty params
- Fixed stale server actions to return "action-not-found" response
- Fixed support for `experimental.swcEnvOptions` config
- Fixed route-level boundary nesting order to match Next.js behavior
- Fixed metadata route suffix exemption list to align with Next.js
- Fixed cache handler config to support `file://` URLs
- Fixed ISR background revalidation errors to be reported via `onRequestError`
- Fixed static metadata URL resolver (`fillStaticMetadataSegment`)
- Fixed `next/font/google` runtime registrations for better stability
- Fixed cache request leaks in App Router
- Fixed middleware cookie handling and external rewrites alignment
- Fixed layout parameter scoping and error boundary handling
- Fixed cached pages to be properly tagged by route pattern
- Fixed cookie precedence preservation in App Routes
- Fixed SSR render and head collection serialization in Pages Router
- Fixed symlink path resolution in standalone package copy
- Fixed static pages to return 405 status for non-action mutations
- Fixed route handlers to reject middleware control responses
- Fixed server-inserted HTML flushing during SSR streaming
- Fixed invalid app route discovery conflicts to be properly rejected
- Fixed RSC client shims to be excluded from dependency optimization

### Performance

- Optimized RSC stream processing by reducing allocations from 3 to 2 tees

### Internal / Chores

- Refactored metadata route pattern helpers for better code sharing
- Extracted app page dispatch logic for better organization
- Extracted RSC runtime primitives for improved modularity
- Extracted early request pipeline helpers
- Shared config support list across compatibility checks
- Extracted app prerender endpoints
- Extracted app route handler dispatch
- Extracted server action RSC flow
- Extracted app RSC manifest construction
- Delegated RSC preload hint normalization
- Delegated RSC route matching

### Contributors

@NathanDrake2406
@Divkix
@james-elicx

## 0.0.45

### New Features

- Implemented complete Next.js Google Fonts support with proper metadata and URL pipeline

### Bug Fixes

- Fixed hash anchors not being restored during browser history navigation
- Fixed stale cache entries not being served properly for `unstable_cache`
- Fixed cache entries not being properly scoped by build ID
- Fixed `NextRequest.url` normalization issues through `nextUrl`
- Fixed action redirects not working correctly in App Router
- Fixed parallel slot routing issues for layouts before the root
- Fixed ownerless URL commits incorrectly releasing snapshots
- Fixed `revalidatePath` not properly expiring route-scoped fetch cache reads
- Fixed dev server crashes from socket errors when clients disconnect unexpectedly
- Fixed middleware headers not being preserved on app boundary responses
- Fixed router accepting dangerous `javascript:` URLs in push/replace/prefetch operations
- Fixed incorrect layout segment selection for named slots
- Fixed Google Fonts axis range validation and build-time option checking
- Enhanced dev server error output to surface `Error.cause` for better debugging

### Internal / Chores

- Updated PostCSS from 8.5.3 to 8.5.10
- Fixed Knip configuration issues
- Various CI improvements and dependency updates

### Contributors

@NathanDrake2406
@MrIago
@james-elicx
@dependabot[bot]

## 0.0.44

### Bug Fixes

- Fixed protocol-relative URL handling to properly guard against percent-encoded delimiters
- Fixed `usePathname` hydration snapshot issues in codex
- Fixed hard navigation to browser URL when RSC fetch returns non-ok response in app router
- Fixed `isPending` state to remain true across RSC-level redirects in app router

### New Features

- Added support for rendering intercept route layouts inside App Router slots

### Internal / Chores

- Added knip for dead code elimination
- Updated bonk to opus 4.7
- Bumped opencode version

### Contributors

@southpolesteve
@james-elicx
@NathanDrake2406

## 0.0.43

### Bug Fixes

- Fixed App Router navigation to properly maintain loading states during programmatic navigation with `router.push()`
- Fixed routing issues with sibling intercepted routes in App Router applications
- Fixed cache headers for route handlers with `revalidate: 0` to properly emit `no-store` Cache-Control directive

### Contributors

@NathanDrake2406

## 0.0.42

### New Features

- Static and dynamic layout detection for skip-header optimization to improve performance
- Layout classification system with build-time wiring into RSC entry points
- Per-layout flags now emitted in RSC payload for better rendering control
- Flat keyed payload system for App Router layout persistence
- Enhanced interception context encoding in App Router payload IDs and caches
- Support for tracking previous URL state for intercepted App Router entries
- Self-hosted Google Font assets now emit proper served URLs

### Bug Fixes

- Fixed race condition in navigation by tracking pending pathname to resolve `isSameRoute` issues during rapid navigation
- Preserved intercepted app-router state across server actions
- Fixed console output preservation for caught app errors in development
- Corrected handling of React hooks used without proper directives, now returns appropriate errors
- Fixed import issues with local navigation module in error boundaries
- Resolved stale parallel slots clearing on traversal in `mergeElements`
- Fixed cached headers/cookies snapshot invalidation in `applyMiddlewareRequestHeaders`
- Middleware request-header overrides now properly applied before App->Pages fallback and to App Route request objects
- Stripped internal prerender auth header from external rewrites for security
- Parallel slot persistence and cache variants now working correctly
- Fixed `searchParams` passing to layout `generateMetadata` function
- Resolved Windows backslash normalization in CSS URL paths
- Fixed CSRF origin wildcard patterns to use segment-based domain matching
- Excluded `@tailwindcss/oxide` from dependency optimization to prevent build issues
- Improved `runWith*` return type narrowing when callback is async

### Internal / Chores

- Extracted various internal components to separate files for better code organization
- Removed internal re-exports from entry points
- Removed 'use server' collision workaround plugin (no longer needed)
- Classification reasons sidecar now behind `VINEXT_DEBUG_CLASSIFICATION` flag
- Centralized request-derived page inputs in app-rsc-entry
- Updated documentation to remove stale information about layout segments

### Contributors

@fengmk2
@NathanDrake2406
@lyzno1
@james-elicx
@467469274
@hyoban
@erezrokah
@Divkix
@Shorebirdmgmt
@southpolesteve

## 0.0.41

### New Features

- Added Content Security Policy (CSP) support for enhanced security

### Bug Fixes

- Fixed font call range tracking during plugin transformations
- Fixed RequestCookies validation to prevent invalid Cookie header mutations
- Fixed URL scheme detection to properly handle control characters
- Fixed app router to reject cyclic Flight payloads in server actions, preventing infinite loops
- Fixed middleware header merging to use proper override semantics in app routes
- Fixed parallel slot parameter handling to correctly apply override params to segment maps
- Fixed middleware header merging for HTML responses to use override semantics
- Silenced unnecessary IMPORT_IS_UNDEFINED warnings for proxy.ts files

### Internal / Chores

- Updated @clerk/nextjs compatibility status from unsupported to partial
- Rebuilt lockfile for dependency consistency

### Contributors

@hyoban
@james-elicx
@Divkix
@Shorebirdmgmt
@southpolesteve
@NathanDrake2406

## 0.0.40

### New Features

- Add client primitives for layout persistence (Slot, Children, mergeElementsPromise) to improve navigation experience

### Bug Fixes

- Fix URL/content mismatch during rapid Pages Router navigation
- Fix NotFoundBoundary positioning by moving it inside Template in per-segment wiring
- Fix template and layout interleaving at each segment level
- Fix URL parameter extraction for intercepting route source routes
- Fix parallel route segment population in LayoutSegmentProvider
- Fix Cache-Control header to emit no-store for pages with revalidate = 0
- Fix redirect() to default to "push" behavior in Server Action context
- Fix server action re-render path by awaiting buildPageElement
- Fix public file serving in production builds
- Fix ResponseCookies to deduplicate Set-Cookie headers and add missing API surface
- Fix middleware header application to intercept route and server action responses
- Fix thenable params and searchParams handling in probePage()
- Fix request context cleanup on stream errors in deferUntilStreamConsumed
- Fix redirect status code validation in NextResponse.redirect()
- Fix multi-valued Set-Cookie header preservation in route handler ISR cache
- Fix standalone dependency resolution issues
- Fix Vite 8 treeshake.preset warning during build

### Internal / Chores

- Extract route wiring from generated entry into typed runtime module
- Remove unused rsc-html-stream dependency
- Address security audit findings
- Bump vulnerable dependencies

### Contributors

@NathanDrake2406
@Debbl
@james-elicx
@hyoban
@Divkix

## 0.0.39

### New Features

- Added standalone self-host output option with aligned production initialization scripts
- Implemented `parallelRoutesKey` support in `useSelectedLayoutSegment` and `useSelectedLayoutSegments` hooks

### Bug Fixes

- Fixed cross-route client navigation hanging issues in Firefox
- Resolved KV cache key format mismatch between build-time and runtime for static serving
- Fixed font self-hosting transform to properly handle nested-brace options objects
- Fixed double-comma syntax errors when font options contain trailing commas
- Fixed route segment revalidation mapping to Nitro routeRules SWR
- Prevented parse errors by skipping MDX files during RSC scan-build process

### Performance

- Added build-time precompression and startup metadata cache for static file serving
- Optimized `resolveParentParams` lookups for better routing performance

### Internal / Chores

- Improved SSR head management and validation
- Enhanced code quality with additional lint rules including preferring `type` over `interface` and disabling explicit `any`
- Added shared test helpers and modern JavaScript syntax improvements
- Enabled pnpm supply chain security rules
- Added comprehensive test running scripts for unit and integration tests
- Expanded gitignore entries for better repository hygiene

### Contributors

@Divkix
@NathanDrake2406
@james-elicx
@sankalpmukim
@ygcaicn

## 0.0.38

### New Features

- Add instrumentation-client support for enhanced application monitoring
- Implement `cacheForRequest()` per-request factory cache for improved data caching patterns

### Bug Fixes

- Fix Pages Router builds to properly run the Cloudflare plugin during build process
- Wire `ctx.waitUntil` for middleware fetch event background tasks in Cloudflare Workers
- Fix Google Fonts plugin state management by using closure variables instead of class properties
- Improve RSC compatibility for `dynamic()` imports and layout segment context
- Resolve App Router playground warnings and stabilize development checks

### Internal / Chores

- Extract image utility functions into dedicated module for better code organization
- Refactor OG asset handling into separate plugin file
- Refactor font processing into dedicated plugin module
- Extract server closure collision fix into standalone plugin
- Consolidate file path resolution logic into unified `resolveEntryPath()` function
- Extract Pages API route runtime for better separation of concerns
- Align Vite 8 bundler configuration
- Add static export end-to-end tests

### Contributors

@james-elicx
@nbardy
@hyoban
@MehediH
@benfavre
@southpolesteve
@haddoumounir
@raed04
@JamesbbBriz

## 0.0.37

### Bug Fixes

- Fixed hydration timing issue where `createFromReadableStream` was incorrectly awaited before calling `hydrateRoot`, which could cause React hydration problems
- Fixed pathname decoding in App Router to Pages Router fallback to properly handle URL segments with encoded characters

### Internal / Chores

- Updated benchmarks to remove Vite 7 runner and upgrade Next.js to version 16.2.1

### Contributors

@southpolesteve

## 0.0.36

### New Features

- Added nextjs-tracker workflow to automatically monitor and track changes in Next.js canary releases

### Bug Fixes

- Fixed `usePathname()` returning "/" during server-side rendering of "use client" page components
- Fixed anchor condition value regex to properly match full strings in routing logic

### Internal / Chores

- Improved nextjs-tracker agent performance by preventing unnecessary codebase exploration
- Enhanced nextjs-tracker workflow reliability with better repository parameter handling
- Refactored Pages runtime to extract page data and ISR functionality into separate modules

### Contributors

@southpolesteve
@Divkix

## 0.0.35

### New Features

- Added support for inline Next.js configuration instead of requiring separate config files
- Enhanced optimize-imports feature to support renamed exports for better import optimization
- Memory cache can now be pre-populated from pre-rendered routes for improved performance

### Bug Fixes

- Fixed handling of non-ASCII characters in route parameters by properly percent-encoding X-Vinext-Params header
- Resolved Node.js compatibility issues with WASM imports in og-font-patch by using dynamic imports
- Fixed timing issue where request context was cleared before HTML streams were fully consumed
- Prevented DOM pollution by stripping priority prop before forwarding to UnpicImage component

### Internal / Chores

- Moved pnpm configuration settings to pnpm-workspace.yaml for better workspace management
- Refactored pages response helpers into separate utilities for improved code organization

### Contributors

@southpolesteve
@hyoban
@NathanDrake2406
@james-elicx

## 0.0.34

### New Features

- Google Fonts are now handled through virtual import rewrites instead of a generated catalog, improving build performance and flexibility

### Bug Fixes

- Fixed TypeScript alias transforms not working correctly in React Server Components builds
- Fixed `useActionState` state becoming undefined when `redirect()` is called during form actions
- Fixed Server-Side Rendering streaming issues in Pages Router applications
- Fixed flight hint regex not matching the correct format for hydration layer hints

### Internal / Chores

- Extracted app page render lifecycle into separate modules for better code organization
- Refactored app page boundary rendering, HTML recovery, and probe runtimes into dedicated modules
- Separated app page boundary helpers, request helpers, and stream helpers into individual utilities
- Improved app page execution helpers organization
- Added documentation for generated entry refactor guidance

### Contributors

@southpolesteve
@yunus25jmi1
@JaredStowell
@james-elicx

## 0.0.33

### New Features

- Optimize barrel imports for RSC-incompatible packages to improve performance and compatibility

### Bug Fixes

- Skip page RSC ISR caching for dynamic requests to prevent incorrect cache behavior

### Performance

- Improved App Router runtime performance through code restructuring and optimization

### Internal / Chores

- Refactored App Router virtual entries into typed runtime modules for better maintainability
- Extracted app page and route handler logic into dedicated helper modules
- Updated nitro dependency to address h3 security vulnerability
- Upgraded vitest to v4 with agent reporter enabled

### Contributors

@southpolesteve
@gentritbiba
@james-elicx

## 0.0.32

### New Features

- Added support for `next/dist/*` internal imports with automatic .js shim aliases generation
- Full `next/compat/router` support is now available
- The `vinext check` command now flags usage of `__dirname` and `__filename` and suggests ESM path APIs instead
- Added `basePath` and `locale` properties to `NextURL` for better compatibility

### Bug Fixes

- Fixed serving of public directory files after middleware execution in production builds
- Page extensions are now properly used for middleware files
- Fixed `getStaticProps` revalidate parsing to be scoped only to the exported function
- Improved `next/head` SSR serializer to validate attribute names
- `Set-Cookie` headers are now properly stripped from fetch cache entries
- Next.js config file loading now throws errors when it fails instead of failing silently
- Fixed `pageExtensions` handling in prerender and excluded underscore-prefixed API files
- Enhanced `vinext check` scanner to work correctly with shimmed modules

### Internal / Chores

- Switched back to `setup-vp@v1` for CI
- Migrated `ssrLoadModule` to use `moduleRunner.import`
- Marked `clientReferenceDedup` as experimental and added fumadocs example

### Contributors

@southpolesteve
@james-elicx
@Boyeep
@hyoban
@NathanDrake2406

## 0.0.31

### New Features

- Added support for `@vitejs/plugin-react` v6 as a peer dependency
- Implemented production prerender pipeline for static site generation
- Added ISR caching support for App Router route handlers
- Implemented prefix-based cache invalidation for `revalidatePath` with layout type
- Added `revalidateByPathPrefix` support to KVCacheHandler
- Propagated Next.js config `serverExternalPackages` to build configuration

### Bug Fixes

- Fixed Flight HL stylesheet hints rewriting during client-side navigation
- Hardened origin validation and proxy request handling for improved security
- Fixed `next/headers` cookie path semantics to align with Next.js behavior
- Preserved named capture groups in Next.js config destinations
- Fixed `after()` function to use `waitUntil` properly in Cloudflare Workers
- Eliminated double middleware execution in hybrid app+pages development mode
- Added missing `ResponseCookies.has()` method implementation
- Fixed `use server` closure variable collision with local declarations
- Resolved concurrent SSR isolation issues for pages router head/router state
- Fixed parallel slot resolution to use closest ancestor instead of farthest
- Prevented user searchParams from leaking into ISR cache
- Fixed SSR preloading of client reference modules before first render
- Merged top-level optimizeDeps with per-environment Vite configuration
- Added `assets.directory` to generated `wrangler.jsonc` configuration
- Added support for `@voidzero-dev/vite-plus-core` as Vite alias

### Internal / Chores

- Migrated build system to Vite Plus
- Moved to pnpm catalogs for dependency management
- Migrated from Wrangler `unstable_dev` to `unstable_startWorker` API
- Enabled TypeScript type-aware checking and validation
- Updated benchmarks to include `@vitejs/plugin-react`

### Contributors

@aidantrabs
@gagipro
@hyoban
@james-elicx
@Jbithell
@mhart
@NathanDrake2406
@southpolesteve

## 0.0.30

### New Features

- Added Pages Router i18n domain routing support

### Bug Fixes

- Fixed `next/head` key deduplication to properly handle duplicate meta tags
- Fixed image optimizer fallback stream reuse issues
- Fixed metadata routes not serving properly in dynamic segments
- Fixed URL object handling in metadata `resolveUrl` function
- Fixed XML special character escaping in sitemap generation
- Fixed query parameter preservation on middleware rewrites in App Router
- Fixed stale background refetch deduplication in fetch cache
- Fixed `MemoryCacheHandler` creating immediately-stale entries when `revalidate: 0` is used
- Fixed `useSelectedLayoutSegment` hook in development mode
- Fixed intercept routes (..) to climb visible route segments instead of filesystem directories
- Fixed `onLoadingComplete` callback support in modern `next/image` shim
- Fixed parsing of `:param(constraint)` syntax in middleware matchers
- Fixed router events `hashChangeStart`, `hashChangeComplete`, and `beforeHistoryChange` emission
- Fixed route handler `Allow` header and default export behavior to align with Next.js
- Fixed missing methods (`set`, `delete`, `clear`, `size`, `toString`) in `RequestCookies`
- Fixed middleware `waitUntil` propagation to Workers execution context
- Fixed per-request i18n locale state using `AsyncLocalStorage`
- Updated import checks to support `next/{mod}.js` file extensions
- Added missing `.js` alias variants for `next/config` and `next/amp`
- Improved metadata scanning to ignore `@slot` and `_private` directories

### Performance

- Unified per-request AsyncLocalStorage into shared request context
- Shared ISR deduplication maps across RSC/SSR environments using `Symbol.for()`

### Internal / Chores

- Upgraded Vitest to v4.1
- Eliminated `as any` and `as unknown as` type assertions
- Added missing `__vinext` globals to `global.d.ts` and removed unsafe casts
- Excluded benchmarks/nextjs from pnpm workspace to prevent dependency hoisting
- Updated Vite beta usage to v8

### Contributors

@benfavre
@Dayifour
@Divkix
@hyoban
@james-elicx
@JaredStowell
@NathanDrake2406

## 0.0.29

### New Features

- Added support for Vite 8's `resolve.tsconfigPaths` option
- Added Next.js-style route report to `vinext build` output, showing discovered routes and their types
- Enhanced metadata support with parity for `appLinks`, `iTunes`, and Twitter player/app cards

### Bug Fixes

- Fixed `useParams()` to be reactive during client-side navigation in App Router
- Fixed Pages Router ISR background regeneration incorrectly re-rendering HTML
- Fixed middleware custom responses corrupting binary bodies in development mode
- Fixed App Router route discovery incorrectly including private folders (those with `_` prefix)
- Fixed `Link` component's `onNavigate` URL resolution for relative hrefs
- Fixed synthetic slot sub-routes being processed without parent default fallback
- Fixed request headers proxy missing iterator method bindings
- Fixed Pages API body parser handling of invalid JSON and repeated form keys
- Fixed App Router route-group and slot collision detection
- Fixed TPR zone resolution for domains with multi-part TLDs (e.g., `.co.uk`)
- Fixed encoded path delimiters being corrupted during route discovery and matching
- Added missing client-side `optimizeDeps` entries for better development experience
- Added `headersSent` guards to prevent duplicate response headers in error handlers
- Improved error reporting by properly registering `reportRequestError` with `ctx.waitUntil` on Cloudflare Workers
- Added Next.js shim JavaScript variants for better compatibility

### Performance

- Replaced O(n) linear route matching with radix trie for faster routing
- Added async I/O and caching for `og-inline-fetch-assets` transform
- Implemented TTL-based eviction sweep for prefetch cache
- Applied various startup and cache micro-optimizations

### Internal / Chores

- Pinned Rollup to patched version addressing CVE-2026-27606
- Added comprehensive tests for `headers()` and `cookies()` in server actions and route handlers
- Added runtime documentation warning on external rewrites and Content-Disposition sanitization

### Contributors

@hyoban
@NathanDrake2406
@JaredStowell
@james-elicx
@Divkix

## 0.0.28

### New Features

- Added ISR (Incremental Static Regeneration) caching support for App Router in production environments with stale-while-revalidate strategy
- Added Node execution context handling for improved compatibility

### Bug Fixes

- Fixed Pages production config headers and redirects handling after middleware rewrites
- Fixed Pages API body parsing and `res.send(Buffer)` behavior to align with Next.js
- Fixed router.pathname to return route pattern instead of resolved path
- Fixed object-form query array serialization in `next/link` and `next/router`
- Fixed router.push/replace to properly honor the `as` parameter
- Fixed Link component to skip locale prefix for absolute and protocol-relative hrefs
- Fixed App Router ISR invalidation to match Next.js behavior for fetch and path tags
- Fixed next/form submitter overrides and query-string GET URLs handling
- Fixed useSearchParams to return ReadonlyURLSearchParams as expected
- Fixed sitemap XML namespaces, video entries, and alternate-language links generation
- Fixed useRouter to honor beforePopState callback when component is mounted
- Fixed route rewrites and redirects to preserve repeated route and query parameters
- Fixed dynamic route discovery to reject conflicting dynamic route siblings
- Fixed Pages Router query arrays and hash preservation in asPath
- Fixed catch-all routes validation to reject non-terminal catch-all routes in both Pages and App routers
- Fixed RSC client references deduplication to prevent module duplication in development
- Fixed next/headers to implement proper readonly semantics and legacy sync compatibility
- Fixed RequestCookie behavior and getAll(name) method implementation
- Fixed middleware object matcher semantics to match Next.js i18n behavior
- Fixed Pages Router production hydration for inlined page modules

### Performance

- Added local tag cache for KV operations to reduce round-trips on cache hits
- Improved fetch cache to register stale-while-revalidate refetch with waitUntil() for better performance
- Fixed ISR cache handler to properly await KV put operations and prevent perpetual STALE status
- Added cache key namespacing by buildId for better ISR cache management

### Internal / Chores

- Refactored ExecutionContext AsyncLocalStorage to be the single source of truth
- Updated ISR implementation to use getRequestExecutionContext() from ALS in background regeneration

### Contributors

@JaredStowell
@NathanDrake2406
@Divkix
@james-elicx

## 0.0.27

### New Features

- Added AsyncLocalStorage support for ExecutionContext (ctx) propagation, enabling better context management across async operations
- Added support for `generateBuildId` in next.config with runtime build ID injection
- Added `generateSitemaps()` support for creating paginated sitemaps

### Bug Fixes

- Fixed handling of single object values for `openGraph.images` and `twitter.images` metadata
- Fixed middleware request header deletions to be properly preserved
- Fixed basePath stripping and redirect prefixing to enforce proper segment boundaries
- Fixed background KV operations and ISR regeneration to register with `ctx.waitUntil` on Cloudflare Workers
- Fixed dynamic GET handlers to avoid shared cache headers
- Fixed dev-mode middleware runner to preserve `x-middleware-request-*` headers
- Moved optional dependencies to peerDependencies to resolve dependency management issues

### Performance

- Improved route matching performance by pre-splitting route patterns and hoisting URL split operations out of match loops
- Added regex caching in middleware matcher for better performance
- Implemented O(1) locale-static redirect indexing
- Added caching for compiled regex patterns in `matchConfigPattern`
- Optimized header handling by lazy-initializing mutable Headers copy in `headersContextFromRequest`

### Internal / Chores

- Added oxfmt formatter for code formatting
- Added automated draft GitHub release creation with AI-generated notes

### Contributors

- @james-elicx
- @NathanDrake2406
- @jokull
- @JaredStowell
- @hyoban

import { headers as nextHeaders } from "next/headers";
import { NextRequest, NextResponse, NextFetchEvent } from "next/server";
import { recordMiddlewareInvocation } from "./instrumentation-state";
import { REQUEST_SIGNAL_OVERRIDE_HEADER } from "./lib/request-signal-probe";

/**
 * App Router middleware that uses NextRequest-specific APIs.
 * This tests that the middleware receives a NextRequest (not a plain Request).
 *
 * Also covers OpenNext compat tests:
 * - Redirect with cookie setting
 * - Rewrite (URL stays, content from another page)
 * - Rewrite with custom status code
 * - Block with 403
 * - Search params forwarding
 */
export async function middleware(request: NextRequest, event: NextFetchEvent) {
  // Test NextRequest.nextUrl - this would fail with TypeError if request is plain Request
  const { pathname } = request.nextUrl;

  // Copies the request's headers onto middleware's response, the mix-up of
  // `{ headers }` with `{ request: { headers } }` that the Next.js docs warn
  // about. The request's framing headers must not frame what is sent.
  // Coverage: tests/app-router-production-server.test.ts
  if (request.nextUrl.searchParams.has("mw-mirror-request-headers")) {
    const headers = new Headers(request.headers);
    headers.set("x-mw-mirrored", "1");
    const target = request.nextUrl.searchParams.get("mw-mirror-request-headers");
    if (target === "redirect") {
      return NextResponse.redirect(new URL("/about", request.url), { headers });
    }
    if (target === "response") {
      return new Response("blocked by middleware", { status: 403, headers });
    }
    return target
      ? NextResponse.rewrite(new URL(target, request.url), { headers })
      : NextResponse.next({ headers });
  }

  // Client-disconnect coverage: tests/node-request-cancellation.test.ts
  if (pathname === "/api/request-signal") {
    if (!request.nextUrl.searchParams.has("override")) return NextResponse.next();
    const headers = new Headers(request.headers);
    headers.set(REQUEST_SIGNAL_OVERRIDE_HEADER, "1");
    return NextResponse.next({ request: { headers } });
  }

  // Middleware cookies must precede the Pages API route's res.appendHeader
  // cookies. Coverage: tests/app-router-production-server.test.ts
  if (pathname === "/api/pages-append-header") {
    const response = NextResponse.next();
    response.cookies.set("mw", "1");
    return response;
  }

  if (pathname === "/internal-header-secret.txt") {
    return new Response("blocked by middleware", {
      status: 403,
      headers: { "content-type": "text/plain" },
    });
  }

  // Matched by the decoded-form `/members only/:path*` source below.
  // A `members=1` cookie admits direct requests; the image optimizer fetches
  // its source without the caller's cookies, as Next.js does.
  if (pathname.startsWith("/members%20only/") && request.cookies.get("members")?.value !== "1") {
    return new Response("blocked by middleware", {
      status: 403,
      headers: { "content-type": "text/plain" },
    });
  }
  // A middleware Cache-Control replaces an admitted public file's default, as
  // in Next.js. Coverage: tests/e2e/app-router-prod/public-file-encoding.spec.ts
  if (
    pathname.startsWith("/members%20only/") &&
    request.nextUrl.searchParams.has("middleware-cache-control")
  ) {
    return NextResponse.next({ headers: { "cache-control": "private, no-store" } });
  }

  if (pathname === "/middleware-image-rewrite") {
    return NextResponse.rewrite(new URL("/_next/image?url=%2Fheart.png&w=640&q=75", request.url));
  }

  // The image endpoint passes through middleware before it reads a source.
  if (pathname === "/_next/image" || pathname === "/_vinext/image") {
    const source = request.nextUrl.searchParams.get("url");
    if (source === "/image-endpoint-guarded.png") {
      return new Response("image endpoint blocked by middleware", {
        status: 403,
        headers: { "content-type": "text/plain" },
      });
    }
    if (source === "/image-endpoint-replaced.png") {
      const target = request.nextUrl.clone();
      target.searchParams.set("url", "/heart.png");
      return NextResponse.rewrite(target);
    }
    // The image handler reads the request headers after middleware's
    // overrides. Coverage: tests/app-router-production-server.test.ts
    if (
      source === "/pixel/mw-drops-if-none-match" ||
      request.headers.has("x-mw-drop-if-none-match")
    ) {
      const headers = new Headers(request.headers);
      headers.delete("if-none-match");
      return NextResponse.next({ request: { headers } });
    }
    const response = NextResponse.next();
    response.headers.set("x-mw-image-endpoint", "true");
    return response;
  }

  if (pathname === "/static-file-header-collision.txt") {
    const response = NextResponse.next();
    response.headers.set("x-vinext-static-file", "/internal-header-secret.txt");
    return response;
  }

  // Ported from Next.js: test/e2e/app-dir/app/middleware.js
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/app/middleware.js
  // The source also exists in pages/, so the client must honor the middleware
  // rewrite to the App Router destination instead of committing a Pages SPA navigation.
  if (pathname === "/exists-but-not-routed") {
    return NextResponse.rewrite(new URL("/about", request.url));
  }

  // A concrete Pages route owns this destination even though the App Router's
  // /docs/[...slug] catch-all also matches it. The Pages data response must run
  // GSSP instead of being replaced by the App rewrite placeholder.
  if (pathname === "/pages-data-rewrite-source") {
    const response = NextResponse.rewrite(new URL("/docs/pages-data-rewrite-target", request.url));
    response.cookies.set("pages-rewrite-session", "middleware", { path: "/" });
    response.headers.set("cache-control", "public, max-age=3600");
    return response;
  }

  // Ported from Next.js: test/e2e/middleware-general/app/middleware-node.js
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-general/app/middleware-node.js
  if (pathname === "/_next/static/middleware-rewrite.js") {
    return new Response("rewritten missing asset", {
      headers: { "content-type": "text/plain" },
    });
  }

  // Without a basePath, these unprefixed destinations resolve. Behind one,
  // they resolve nothing, as in Next.js.
  if (pathname === "/middleware-rewrite-unprefixed/page") {
    return NextResponse.rewrite(new URL("/about", request.url));
  }
  if (pathname === "/middleware-rewrite-unprefixed/file") {
    return NextResponse.rewrite(new URL("/heart.png", request.url));
  }
  // Image sources that redirect. The image endpoint follows a redirect up to
  // images.maximumRedirects. Coverage: tests/app-router-production-server.test.ts
  // A route-shaped source, with no image extension, as in Next.js'
  // test/e2e/image-optimizer-internal-redirect ("/redirect-relative").
  if (pathname === "/image-source-redirect.png" || pathname === "/image-source-redirect") {
    return NextResponse.redirect(new URL("/heart.png", request.url));
  }
  // Redirects to the build asset named by the rest of the path, which keeps
  // the policy of the URL requested rather than the asset's immutable one.
  if (pathname.startsWith("/image-source-redirect-to/")) {
    return NextResponse.redirect(
      new URL(pathname.slice("/image-source-redirect-to".length), request.url),
    );
  }
  if (pathname === "/image-source-redirect-loop.png") {
    return NextResponse.redirect(new URL("/image-source-redirect-loop.png", request.url));
  }
  if (pathname === "/middleware-rewrite-unprefixed/control") {
    // nextUrl keeps the basePath, so this destination resolves either way.
    const target = request.nextUrl.clone();
    target.pathname = "/about";
    return NextResponse.rewrite(target);
  }

  // No App route matches this href, so only the server can resolve it. A
  // default <Link> to it must still be prefetched, as in Next.js.
  // Coverage: tests/e2e/app-router-prod/middleware-rewrite-prefetch.spec.ts
  if (pathname === "/middleware-rewrite-prefetch-target") {
    return NextResponse.rewrite(new URL("/about", request.url));
  }
  // The same for a dynamically rendered route with no loading boundary: its
  // loading-shell prefetch carries the head of the route it rewrites to.
  // Coverage: tests/e2e/app-router-prod/metadata-streaming-head-prefetch.spec.ts
  if (pathname === "/metadata-streaming-rewritten-slow") {
    return NextResponse.rewrite(new URL("/metadata-streaming-prefetch/slow", request.url));
  }

  if (pathname.startsWith("/encoded-parity/middleware/")) {
    const target = request.nextUrl.clone();
    target.pathname = pathname.replace("/encoded-parity/middleware/", "/encoded-parity/page/");
    return NextResponse.rewrite(target);
  }
  // Serves the default locale without a prefix, as i18n middleware does.
  // Coverage: tests/e2e/app-router/nextjs-compat/optimistic-rewrite.spec.ts
  if (pathname.startsWith("/nextjs-compat/optimistic-rewrite/")) {
    const rest = pathname.slice("/nextjs-compat/optimistic-rewrite".length);
    // A moved dataset redirects to the account of the same id.
    // Coverage: tests/e2e/app-router/nextjs-compat/optimistic-rewrite-mismatch.spec.ts
    const moved = /^\/en\/datasets\/moved-([^/]+)$/.exec(rest);
    if (moved) {
      const target = request.nextUrl.clone();
      target.pathname = `/nextjs-compat/optimistic-rewrite/en/accounts/${moved[1]}`;
      target.search = "";
      return NextResponse.redirect(target);
    }
    // An alias serves the dataset of another id: the same route, other params.
    // Coverage: tests/e2e/app-router/nextjs-compat/optimistic-rewrite-mismatch.spec.ts
    const alias = /^\/en\/datasets\/alias-([^/]+)$/.exec(rest);
    if (alias) {
      const target = request.nextUrl.clone();
      target.pathname = `/nextjs-compat/optimistic-rewrite/en/datasets/${alias[1]}`;
      return NextResponse.rewrite(target);
    }
    // The guides index serves the home guide: the optional catch-all the URL
    // leaves empty gets a value.
    // Coverage: tests/e2e/app-router/nextjs-compat/optimistic-rewrite-mismatch.spec.ts
    if (rest === "/en/guides") {
      const target = request.nextUrl.clone();
      target.pathname = "/nextjs-compat/optimistic-rewrite/en/guides/home";
      return NextResponse.rewrite(target);
    }
    if (!rest.startsWith("/en/") && !rest.startsWith("/ja/")) {
      const target = request.nextUrl.clone();
      target.pathname = `/nextjs-compat/optimistic-rewrite/ja${rest}`;
      return NextResponse.rewrite(target);
    }
  }
  // Adds a version segment to the path, as a deployment-pinning rewrite does.
  // Coverage: tests/e2e/app-router/mw-rewrite-slot-refresh.spec.ts
  if (pathname.startsWith("/mw-rewrite-slot-refresh/p/")) {
    const target = request.nextUrl.clone();
    target.pathname = pathname.replace("/mw-rewrite-slot-refresh/", "/mw-rewrite-slot-refresh/v1/");
    return NextResponse.rewrite(target);
  }
  if (pathname.startsWith("/encoded-parity/rewrite-any/")) {
    const target = request.nextUrl.clone();
    target.pathname = pathname.replace("/encoded-parity/rewrite-any/", "/encoded-parity/");
    return NextResponse.rewrite(target);
  }

  // Record this invocation so tests can detect double-execution.
  // In a hybrid app+pages fixture the Vite connect handler runs middleware
  // via ssrLoadModule (SSR env) and then the RSC entry runs it again inline
  // (RSC env). A single request should produce exactly one invocation.
  recordMiddlewareInvocation(pathname);

  // Regression for cloudflare/vinext#1480: a node-runtime middleware that
  // reads the request body on POST (auth, logging, body-size accounting, …)
  // and then falls through must NOT prevent the downstream server-action POST
  // from being intercepted and reading its own body. We consume the body here
  // exactly as Next.js' `middleware-node.js` fixture does, then `.next()`.
  if (pathname === "/nextjs-compat/action-node-mw" && request.method === "POST") {
    await request.text();
    return NextResponse.next();
  }

  if (
    pathname.startsWith("/action-cache-control") &&
    request.nextUrl.searchParams.has("middleware-cache-control")
  ) {
    const response = NextResponse.next();
    response.headers.set("Cache-Control", "public, max-age=60");
    if (request.nextUrl.searchParams.has("middleware-action-redirect")) {
      response.headers.set("x-action-redirect", "/action-cache-control/config-policy");
    }
    return response;
  }

  // next.config.ts adds config headers to /external-headers/* and proxies its
  // before-files, after-files and fallback paths to the local upstream.
  // Middleware proxies /external-headers/middleware/* there itself.
  if (pathname.startsWith("/external-headers/")) {
    const upstreamPort = request.headers.get("x-test-upstream-port");
    const middlewarePath = pathname.slice("/external-headers/middleware".length);
    const search = request.nextUrl.searchParams;
    // Middleware's request header override for the upstream.
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set("x-mw-request-header", "1");
    const init = search.has("middleware-request-header")
      ? { request: { headers: requestHeaders } }
      : undefined;
    const response =
      pathname.startsWith("/external-headers/middleware/") && /^\d+$/.test(upstreamPort ?? "")
        ? NextResponse.rewrite(`http://127.0.0.1:${upstreamPort}${middlewarePath}`, init)
        : NextResponse.next(init);
    if (search.has("middleware-cookie")) {
      response.cookies.set("middleware-cookie", "1", { path: "/" });
    }
    if (search.has("middleware-header")) response.headers.set("x-mw-response-header", "1");
    if (search.has("middleware-cache-control")) {
      response.headers.set("Cache-Control", "private, max-age=7");
    }
    return response;
  }

  // next.config.ts adds a config Set-Cookie to these paths. Middleware's own
  // cookie replaces it, as in Next.js.
  if (pathname === "/config-cookie-redirect" || pathname === "/config-cookie-response") {
    const response =
      pathname === "/config-cookie-redirect"
        ? NextResponse.redirect(new URL("/about", request.url))
        : new NextResponse("from middleware");
    if (request.nextUrl.searchParams.has("middleware-cookie")) {
      response.cookies.set("middleware-cookie", "1", { path: "/" });
    }
    // Next.js ignores an empty middleware Set-Cookie.
    if (request.nextUrl.searchParams.has("empty-middleware-cookie")) {
      response.headers.set("Set-Cookie", "");
    }
    return response;
  }
  if (pathname === "/api/config-cookie" && request.nextUrl.searchParams.has("middleware-cookie")) {
    const response = NextResponse.next();
    response.cookies.set("middleware-cookie", "1", { path: "/" });
    return response;
  }
  // Next.js ignores an empty middleware Set-Cookie.
  if (
    pathname === "/api/config-cookie" &&
    request.nextUrl.searchParams.has("empty-middleware-cookie")
  ) {
    return NextResponse.next({ headers: { "Set-Cookie": "" } });
  }

  // Test NextRequest.cookies - this would fail with TypeError if request is plain Request
  const sessionToken = request.cookies.get("session");
  const acceptsRsc = request.headers.get("accept")?.startsWith("text/x-component") ?? false;

  if (acceptsRsc && pathname === "/rsc-fetch-redirect-src") {
    return NextResponse.redirect(new URL("/rsc-fetch-error-target", request.url), 307);
  }

  if (acceptsRsc && pathname === "/rsc-fetch-error-target") {
    return new Response("<html><body><h1>Internal Server Error</h1></body></html>", {
      status: 500,
      headers: { "content-type": "text/html" },
    });
  }

  const response = NextResponse.next();

  // Add headers to prove middleware ran and NextRequest APIs worked
  response.headers.set("x-mw-pathname", pathname);
  response.headers.set("x-mw-ran", "true");

  if (pathname === "/config-link-preload" && request.nextUrl.searchParams.has("middleware-link")) {
    response.headers.set("Link", '</middleware.css>; rel="preload"; as="style"');
    return response;
  }

  if (sessionToken) {
    response.headers.set("x-mw-has-session", "true");
  }

  if (pathname === "/api/auth-challenge" || pathname === "/api/pages-auth-challenge") {
    response.headers.set("WWW-Authenticate", 'Basic realm="middleware"');
    response.headers.set("Proxy-Authenticate", 'Basic realm="middleware"');
    response.headers.set("x-auth-source", "middleware");
    return response;
  }

  // Sliding-session refresh: re-issue the session cookie with a renewed
  // expiry. The route handler's logout/rotation cookie must still win.
  if (pathname === "/api/session-refresh" && sessionToken) {
    response.cookies.set("session", sessionToken.value, {
      path: "/",
      httpOnly: true,
      maxAge: 600,
    });
    return response;
  }

  // Redirect /middleware-redirect to /about (with cookie, like OpenNext)
  // Ref: opennextjs-cloudflare middleware.ts — redirect with set-cookie header
  // Same-origin redirect to a double-slash path. vinext must keep the
  // Location absolute so it never becomes protocol-relative.
  if (pathname === "/middleware-redirect-double-slash") {
    return NextResponse.redirect(`${request.nextUrl.origin}//`);
  }

  if (pathname === "/middleware-redirect") {
    return NextResponse.redirect(new URL("/about", request.url), {
      headers: { "set-cookie": "middleware-redirect=success; Path=/" },
    });
  }

  // Rewrite /middleware-rewrite to render / content (URL stays the same)
  // Ref: opennextjs-cloudflare middleware.ts — NextResponse.rewrite
  if (pathname === "/middleware-rewrite") {
    const target = request.nextUrl.clone();
    target.pathname = "/";
    return NextResponse.rewrite(target);
  }

  // Used by Vitest: nextjs-compat/hooks.test.ts — verifies usePathname()
  // returns the CANONICAL URL (the one the user sees) after a middleware
  // rewrite, not the internal rewrite target. Mirrors the Next.js test
  // semantics for `/rewritten-use-pathname` via a middleware rewrite.
  if (pathname === "/middleware-rewritten-use-pathname") {
    return NextResponse.rewrite(new URL("/nextjs-compat/hooks-search", request.url));
  }

  // Ported from Next.js: test/e2e/middleware-rewrites/app/middleware.js
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-rewrites/app/middleware.js
  if (pathname === "/middleware-external-rewrite") {
    const target =
      request.headers.get("x-middleware-test-rewrite-target") ??
      process.env.TEST_MIDDLEWARE_EXTERNAL_PROXY_TARGET;
    if (target) {
      const rewriteTarget = new URL("/middleware-external-target", target);
      rewriteTarget.search = request.nextUrl.search;
      const override = request.headers.get("x-middleware-test-request-override");
      if (override === "stray-forwarded-value") {
        const response = NextResponse.rewrite(rewriteTarget);
        response.headers.set("x-middleware-request-x-added", "forged-by-middleware");
        return response;
      }
      if (override === "1" || override === "strip-credentials") {
        const headers = new Headers(request.headers);
        headers.set("x-added", "from-middleware");
        headers.set("x-hello-from-middleware1", "hello");
        headers.set("x-hello-from-middleware2", "world");
        // Credentials deleted here must not reach the external target (#1121 regression).
        if (override === "strip-credentials") {
          headers.delete("cookie");
          headers.delete("authorization");
        }
        return NextResponse.rewrite(rewriteTarget, { request: { headers } });
      }
      return NextResponse.rewrite(rewriteTarget);
    }
  }

  // Rewrite with query params — the rewrite URL's query string should be
  // visible to the target page via searchParams props and useSearchParams().
  if (pathname === "/middleware-rewrite-query") {
    return NextResponse.rewrite(
      new URL("/search-query?searchParams=from-rewrite&extra=injected", request.url),
    );
  }

  // Issue #1342 / Next.js parity: middleware preserves the original request's
  // query by mutating `request.nextUrl` (which carries the existing search)
  // rather than constructing a fresh path-only URL. Mirrors Next.js:
  // test/e2e/middleware-rewrites/app/middleware.js — `url.pathname = '/x'` then
  // `NextResponse.rewrite(url)`.
  if (pathname === "/middleware-rewrite-keep-original-query") {
    const target = request.nextUrl.clone();
    target.pathname = "/search-query";
    return NextResponse.rewrite(target);
  }

  // Rewrite with custom status code
  // Ref: opennextjs-cloudflare middleware.ts — NextResponse.rewrite with status
  if (pathname === "/middleware-rewrite-status") {
    return NextResponse.rewrite(new URL("/", request.url), {
      status: 403,
    });
  }

  // Issue #4946: middleware sets a status, then the route calls redirect() /
  // permanentRedirect(). The redirect's own 307/308 must win.
  if (pathname === "/middleware-rewrite-status-redirect") {
    return NextResponse.rewrite(new URL("/middleware-status-redirect-target", request.url), {
      status: 404,
    });
  }
  if (pathname === "/middleware-rewrite-status-redirect-route") {
    return NextResponse.rewrite(new URL("/api/middleware-status-redirect-route", request.url), {
      status: 404,
    });
  }
  if (pathname === "/middleware-rewrite-status-gssp-redirect") {
    return NextResponse.rewrite(new URL("/middleware-status-gssp-redirect", request.url), {
      status: 404,
    });
  }
  if (pathname === "/middleware-status-permanent-redirect") {
    return NextResponse.next({ status: 404 });
  }

  // Action forward loop test: rewrite POSTs from /nextjs-compat/action-forward-loop
  // to /nextjs-compat/action-forward-loop-rewrite so the receiving page does not
  // bundle the action. Without the x-action-forwarded guard, a multi-worker
  // deployment would loop indefinitely. In vinext's single-worker model, the
  // guard still fires defensively when the header is injected.
  if (pathname === "/nextjs-compat/action-forward-loop" && request.method === "POST") {
    return NextResponse.rewrite(new URL("/nextjs-compat/action-forward-loop-rewrite", request.url));
  }

  // Block /middleware-blocked with custom response
  if (pathname === "/middleware-blocked") {
    return new Response("Blocked by middleware", { status: 403 });
  }

  if (pathname === "/admin") {
    return new Response("Blocked by middleware", { status: 403 });
  }

  // A pathname comparison, as in the Next.js authentication guide.
  if (pathname === "/encoded-parity/sibling/guarded") {
    return new Response("Blocked by middleware", { status: 403 });
  }

  // Throw an error to test that middleware errors return 500, not bypass auth
  if (pathname === "/middleware-throw") {
    throw new Error("middleware crash");
  }

  // Test event and event.waitUntil (needed for Clerk etc)
  if (pathname === "/middleware-event") {
    if (!event || typeof event.waitUntil !== "function") {
      return new Response("Missing event.waitUntil", { status: 500 });
    }
    event.waitUntil(Promise.resolve());
    return new Response("Event OK", { status: 200 });
  }

  if (pathname === "/middleware-fetch-dedupe") {
    const target = process.env.TEST_FETCH_DEDUPE_TARGET;
    if (!target) {
      return Response.json({ error: "missing TEST_FETCH_DEDUPE_TARGET" }, { status: 500 });
    }

    const first = await fetch(target, { cache: "no-store" });
    const second = await fetch(target, { cache: "no-store" });
    const firstBody = (await first.json()) as { count: number };
    const secondBody = (await second.json()) as { count: number };
    return Response.json({ counts: [firstBody.count, secondBody.count] });
  }

  // Inject mw-before-user=1 cookie for beforeFiles rewrite gating test.
  // In App Router order, beforeFiles rewrites run after middleware, so they
  // should see this cookie. The /mw-gated-before rule in next.config.ts has:
  // [cookie:mw-before-user], which matches when ?mw-auth is present.
  if (pathname === "/mw-gated-before" && request.nextUrl.searchParams.has("mw-auth")) {
    const headers = new Headers(request.headers);
    const existing = headers.get("cookie") ?? "";
    headers.set("cookie", existing ? existing + "; mw-before-user=1" : "mw-before-user=1");
    return NextResponse.next({ request: { headers } });
  }

  // Inject mw-fallback-user=1 cookie for fallback rewrite gating test.
  // Fallback rewrites run after middleware and after a 404 from route matching.
  // The /mw-gated-fallback rule has: [cookie:mw-fallback-user].
  if (pathname === "/mw-gated-fallback" && request.nextUrl.searchParams.has("mw-auth")) {
    const headers = new Headers(request.headers);
    const existing = headers.get("cookie") ?? "";
    headers.set("cookie", existing ? existing + "; mw-fallback-user=1" : "mw-fallback-user=1");
    return NextResponse.next({ request: { headers } });
  }

  // Inject mw-pages-fallback-user=1 cookie for mixed app/pages fallback routing.
  // This ensures the host dev shell can still match a Pages-targeted fallback
  // rewrite in a mixed project after the middleware header ownership changes.
  if (pathname === "/mw-gated-fallback-pages" && request.nextUrl.searchParams.has("mw-auth")) {
    const headers = new Headers(request.headers);
    const existing = headers.get("cookie") ?? "";
    headers.set(
      "cookie",
      existing ? existing + "; mw-pages-fallback-user=1" : "mw-pages-fallback-user=1",
    );
    return NextResponse.next({ request: { headers } });
  }

  // Gate the hybrid Pages -> App API fallback rewrite on a request cookie
  // injected by middleware. The Pages dev pipeline owns this middleware pass,
  // so its App handoff must carry both the resolved target and request headers.
  if (
    pathname.startsWith("/api/pages-fallback-to-app/") &&
    request.nextUrl.searchParams.has("mw-auth")
  ) {
    const headers = new Headers(request.headers);
    const existing = headers.get("cookie") ?? "";
    headers.set(
      "cookie",
      existing ? existing + "; mw-api-fallback-user=1" : "mw-api-fallback-user=1",
    );
    return NextResponse.next({ request: { headers } });
  }

  // Middleware headers take precedence over next.config.js headers for the same key.
  // Middleware sets e2e-headers=middleware; config sets e2e-headers=next.config.js via /(.*).
  // Ref: opennextjs-cloudflare headers.test.ts — "Middleware headers override next.config.js headers"
  if (pathname === "/headers/override-from-middleware") {
    const res = NextResponse.next();
    res.headers.set("e2e-headers", "middleware");
    return res;
  }

  // Used by Vitest: a 404's subresource check reads the request headers as
  // middleware left them.
  if (pathname === "/subresource-404/mw-add-dest.png") {
    const headers = new Headers(request.headers);
    headers.set("sec-fetch-dest", "image");
    return NextResponse.next({ request: { headers } });
  }
  if (pathname === "/subresource-404/mw-delete-dest.png") {
    const headers = new Headers(request.headers);
    headers.delete("sec-fetch-dest");
    return NextResponse.next({ request: { headers } });
  }
  // The plain-text 404 keeps its status and content type over these.
  if (pathname === "/subresource-404/mw-status.png") {
    return NextResponse.next({
      status: 201,
      headers: { "content-type": "image/png", "x-subresource-mw": "1" },
    });
  }

  if (pathname === "/header-override-delete" || pathname === "/api/header-override-delete") {
    const headers = new Headers(request.headers);
    headers.delete("authorization");
    headers.delete("cookie");
    headers.set("x-from-middleware", "hello-from-middleware");
    return NextResponse.next({ request: { headers } });
  }

  if (pathname === "/api/header-override-stray") {
    const response = NextResponse.next();
    response.headers.set("x-middleware-request-x-added", "forged-by-middleware");
    return response;
  }

  // Next.js copies every non-empty middleware response header onto the
  // request after the override translation, replacing what the client sent.
  if (
    pathname === "/header-response-merge" ||
    pathname === "/api/header-response-merge" ||
    pathname === "/pages-header-response-merge" ||
    pathname === "/api/pages-header-response-merge"
  ) {
    const headers = new Headers(request.headers);
    headers.set("x-viewer-role", "from-override");
    const response = request.nextUrl.searchParams.has("override")
      ? NextResponse.next({ request: { headers } })
      : NextResponse.next();
    response.headers.set("x-viewer-role", "visitor");
    response.headers.set("x-empty-from-middleware", "");
    response.cookies.set("merged-cookie", "1");
    response.cookies.set("merged-cookie-2", "2");
    return response;
  }

  // Regression for a bug where a middleware that reads `next/headers` →
  // `headers()` before returning a `NextResponse.next({ request: { headers } })`
  // override leaked the pre-override snapshot into the Server Component.
  //
  // Discovered with @clerk/nextjs, whose internal `clerkClient()` calls
  // `await headers()` via `buildRequestLike()` during middleware execution.
  // That call cached the sealed read-only Headers view on the shared
  // HeadersContext. Afterwards, `applyMiddlewareRequestHeaders()` replaced
  // `ctx.headers` with the override view but never invalidated the cached
  // sealed snapshot, so the Server Component's later `headers()` call
  // returned the original request headers — `x-from-middleware` was missing
  // and deleted credential headers were still visible.
  if (pathname === "/header-override-after-prior-access") {
    // 1. Prime the sealed Headers cache via an early `headers()` read — this
    //    is the step that a real-world middleware like Clerk performs under
    //    the covers.
    await nextHeaders();

    // 2. Apply the header override. A correct implementation must invalidate
    //    the cached sealed snapshot so this override reaches the render.
    const headers = new Headers(request.headers);
    headers.delete("authorization");
    headers.delete("cookie");
    headers.set("x-from-middleware", "hello-from-middleware");
    return NextResponse.next({ request: { headers } });
  }

  if (pathname === "/pages-header-override-delete") {
    const headers = new Headers(request.headers);
    headers.delete("authorization");
    headers.delete("cookie");
    headers.set("x-from-middleware", "hello-from-middleware");
    return NextResponse.next({ request: { headers } });
  }

  // Locale rewrite for interception-dynamic-segment-middleware suite.
  // Scoped exclusively to /interception-mw/* to avoid interfering with other tests.
  // Mirrors Next.js: test/e2e/app-dir/interception-dynamic-segment-middleware/middleware.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/interception-dynamic-segment-middleware/middleware.ts
  if (pathname === "/interception-mw" || pathname.startsWith("/interception-mw/")) {
    const withoutPrefix = pathname.slice("/interception-mw".length); // → /foo/p/1
    const locale = "en";
    const hasLocale = withoutPrefix.startsWith(`/${locale}/`) || withoutPrefix === `/${locale}`;
    if (!hasLocale) {
      const target = request.nextUrl.clone();
      target.pathname = `/interception-mw/${locale}${withoutPrefix}`;
      return NextResponse.rewrite(target);
    }
  }

  // Hands the requested pathname to the owner layout of an intercepted slot,
  // so a refresh shows which request rendered that layout.
  // Coverage: tests/e2e/app-router/interception-refresh-middleware-headers.spec.ts
  if (pathname.startsWith("/intercept-refresh-mw/")) {
    const headers = new Headers(request.headers);
    headers.set("x-intercept-refresh-mw", pathname);
    return NextResponse.next({ request: { headers } });
  }

  // Redirects a refresh once to another search of the same page, then clears
  // its cookie, so a later request for the old search renders it.
  // Coverage: tests/e2e/app-router/retained-slot-search-refresh.spec.ts
  if (
    pathname === "/nextjs-compat/retained-slot-search/one" &&
    request.nextUrl.searchParams.get("value") === "redirect-from" &&
    request.cookies.has("retained-slot-search-redirect")
  ) {
    const target = request.nextUrl.clone();
    target.searchParams.set("value", "redirected");
    const response = NextResponse.redirect(target);
    response.cookies.delete("retained-slot-search-redirect");
    return response;
  }

  // An interception source whose public pathname names a page without the
  // intercepted slot, rewritten to a page that has it.
  if (pathname === "/nextjs-compat/intercept-source-group/club/moved") {
    const target = request.nextUrl.clone();
    target.pathname = "/nextjs-compat/intercept-source-group/club/acme";
    return NextResponse.rewrite(target);
  }

  // Forward search params as a header for RSC testing
  // Ref: opennextjs-cloudflare middleware.ts — search-params header
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(
    "x-search-params",
    `mw/${request.nextUrl.searchParams.get("searchParams") || ""}`,
  );
  const r = NextResponse.next({
    request: { headers: requestHeaders },
  });
  if (
    pathname.startsWith("/use-client-page-pathname") &&
    request.nextUrl.searchParams.has("csp-nonce")
  ) {
    r.headers.set(
      "content-security-policy",
      "script-src 'nonce-vinext-test-nonce' 'strict-dynamic';",
    );
  }
  if (
    pathname.startsWith("/use-client-page-pathname") &&
    request.nextUrl.searchParams.has("csp-default-src")
  ) {
    r.headers.set("content-security-policy", "default-src 'nonce-vinext-test-nonce';");
  }
  if (
    pathname.startsWith("/use-client-page-pathname") &&
    request.nextUrl.searchParams.has("csp-report-only")
  ) {
    r.headers.set(
      "content-security-policy-report-only",
      "script-src 'nonce-vinext-test-nonce' 'strict-dynamic';",
    );
  }
  if (pathname === "/script-nonce" || pathname.startsWith("/script-nonce/")) {
    r.headers.set(
      "content-security-policy",
      "script-src 'nonce-vinext-test-nonce' 'strict-dynamic';",
    );
  }
  if (
    (pathname === "/revalidate-test" || pathname.startsWith("/beforeinteractive-head-ordering")) &&
    request.nextUrl.searchParams.has("csp-nonce")
  ) {
    const nonce = request.nextUrl.searchParams.get("csp-nonce") ?? "vinext-test-nonce";
    r.headers.set("content-security-policy", `script-src 'nonce-${nonce}' 'strict-dynamic';`);
  }
  if (
    pathname.startsWith("/nextjs-compat/dynamic") &&
    request.nextUrl.searchParams.has("csp-nonce")
  ) {
    r.headers.set(
      "content-security-policy",
      "script-src 'nonce-vinext-test-nonce' 'strict-dynamic';",
    );
  }
  if (pathname.startsWith("/font-navigation/") && request.nextUrl.searchParams.has("csp-nonce")) {
    r.headers.set(
      "content-security-policy",
      "script-src 'nonce-vinext-test-nonce' 'strict-dynamic'; style-src 'nonce-vinext-test-nonce';",
    );
  }
  if (pathname.startsWith("/metadata-icons-stream")) {
    r.headers.set(
      "content-security-policy",
      "script-src 'nonce-vinext-test-nonce' 'strict-dynamic';",
    );
  }
  r.headers.set("x-mw-pathname", pathname);
  r.headers.set("x-mw-ran", "true");
  if (pathname === "/about") {
    r.headers.set(
      "x-action-target-saw-source",
      request.headers.get("x-action-source-only") ?? "missing",
    );
  }
  if (sessionToken) {
    r.headers.set("x-mw-has-session", "true");
  }
  return r;
}

export const config = {
  // Declare the Node.js runtime so the `/nextjs-compat/action-node-mw`
  // server-action regression (cloudflare/vinext#1480) faithfully mirrors
  // Next.js' `middleware-node.js` fixture (`export const config = { runtime:
  // 'nodejs' }`). vinext runs all middleware on Node regardless of this value:
  // middleware dispatch reads config only via `middlewareMatcher()` (i.e.
  // `config.matcher`) with no `config.runtime` branch — see
  // packages/vinext/src/server/middleware-runtime.ts (resolveMiddlewareModuleHandler /
  // middlewareMatcher). So this is a behavioural no-op for the other matcher
  // entries — but it guards the named scenario and documents intent.
  runtime: "nodejs",
  matcher: [
    "/about",
    "/image-source-redirect.png",
    "/image-source-redirect",
    "/image-source-redirect-loop.png",
    "/image-source-redirect-to/:path*",
    "/api/request-signal",
    "/exists-but-not-routed",
    "/pages-data-rewrite-source",
    "/middleware-redirect",
    "/middleware-redirect-double-slash",
    "/middleware-rewrite",
    "/middleware-rewritten-use-pathname",
    "/middleware-external-rewrite",
    "/middleware-rewrite-query",
    "/middleware-rewrite-keep-original-query",
    "/middleware-rewrite-status",
    "/middleware-rewrite-status-redirect",
    "/middleware-status-permanent-redirect",
    "/middleware-rewrite-status-redirect-route",
    "/middleware-rewrite-status-gssp-redirect",
    "/middleware-rewrite-unprefixed/:path*",
    "/middleware-rewrite-prefetch-target",
    "/metadata-streaming-rewritten-slow",
    "/middleware-blocked",
    "/internal-header-secret.txt",
    "/static-file-header-collision.txt",
    "/members only/:path*",
    "/_next/image",
    "/_vinext/image",
    "/middleware-image-rewrite",
    "/admin",
    "/encoded-parity/middleware/:path*",
    "/encoded-parity/rewrite-any/:path*",
    "/mw-rewrite-slot-refresh/:path*",
    "/nextjs-compat/optimistic-rewrite/:path*",
    "/encoded-parity/sibling/:path*",
    "/middleware-throw",
    "/middleware-event",
    "/middleware-fetch-dedupe",
    "/search-query",
    "/headers/override-from-middleware",
    "/header-override-delete",
    "/api/header-override-delete",
    "/subresource-404/:path*",
    "/api/session-refresh",
    "/api/auth-challenge",
    "/api/pages-auth-challenge",
    "/api/config-cookie",
    "/config-cookie-redirect",
    "/config-cookie-response",
    "/external-headers/:path*",
    "/api/header-override-stray",
    "/header-response-merge",
    "/api/header-response-merge",
    "/pages-header-response-merge",
    "/api/pages-header-response-merge",
    "/api/pages-og",
    "/api/pages-append-header",
    "/api/pages-fallback-to-app/:path*",
    "/header-override-after-prior-access",
    "/pages-header-override-delete",
    "/revalidate-test",
    "/script-nonce/:path*",
    "/script-manual-nonce",
    "/pages-script-manual-nonce",
    "/nextjs-compat/dynamic/:path*",
    "/nextjs-compat/action-forward-loop",
    "/nextjs-compat/action-node-mw",
    "/action-cache-control/:path*",
    "/metadata-icons-stream/:path*",
    "/font-navigation/:path*",
    "/config-link-preload",
    "/use-client-page-pathname/:path*",
    "/rsc-fetch-redirect-src",
    "/rsc-fetch-error-target",
    "/",
    "/mw-gated-before",
    "/mw-gated-fallback",
    "/_next/static/middleware-rewrite.js",
    {
      source: "/mw-object-gated",
      has: [{ type: "header", key: "x-mw-allow", value: "1" }],
      missing: [{ type: "cookie", key: "mw-blocked" }],
    },
    "/mw-gated-fallback-pages",
    "/photos/:path*",
    "/interception-mw/:path*",
    "/intercept-refresh-mw/:path*",
    "/nextjs-compat/intercept-source-group/club/moved",
    "/nextjs-compat/retained-slot-search/one",
    "/actions",
    "/beforeinteractive-head-ordering/:path*",
    "/beforeinteractive-head-ordering",
  ],
};

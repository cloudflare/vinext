/**
 * Next.js's errors for a Cache Components route whose prerender left its
 * static shell empty: data read outside every `<Suspense>` blocks the route.
 *
 * Ported verbatim from Next.js: packages/next/src/server/app-render/blocking-route-messages.ts
 * (createRuntimeBodyError :1-10, createDynamicBodyError :12-22,
 * createDynamicOrRuntimeBodyError :86-101), thrown by
 * app-render/dynamic-rendering-validation.ts (:545, :778, throwIfDisallowedDynamic :840-904).
 */

export function createRuntimeBodyError(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered runtime data during prerendering.\n\n` +
      `\`cookies()\`, \`headers()\`, \`params\`, or \`searchParams\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.\n\n` +
      `Ways to fix this:\n` +
      `  - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access\n` +
      `  - [block] Set \`export const instant = false\` to allow a blocking route\n\n` +
      `Learn more: https://nextjs.org/docs/messages/blocking-prerender-runtime`,
  );
}

export function createDynamicBodyError(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered uncached data during prerendering.\n\n` +
      `\`fetch(...)\` or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.\n\n` +
      `Ways to fix this:\n` +
      `  - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access\n` +
      `  - [cache] Cache the data access with \`"use cache"\` (does not apply to \`connection()\`)\n` +
      `  - [block] Set \`export const instant = false\` to allow a blocking route\n\n` +
      `Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic`,
  );
}

/**
 * For a blocked shell whose cause isn't known, as Next.js's build-time static
 * validation reports one.
 */
export function createDynamicOrRuntimeBodyError(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered uncached or runtime data during prerendering.\n\n` +
      `\`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.\n\n` +
      `Ways to fix this:\n` +
      `  - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access\n` +
      `  - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)\n` +
      `  - [block] Set \`export const instant = false\` to allow a blocking route\n\n` +
      `Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic`,
  );
}

// ── Metadata and viewport ────────────────────────────────────────────────────
// A hole in generateMetadata() or generateViewport() (shims/framework-boundaries.tsx).
// Ported verbatim from Next.js: blocking-route-messages.ts (createRuntimeMetadataError
// :117-127, createDynamicMetadataError :153-163, createRuntimeViewportError
// :177-187, createDynamicViewportError :213-223, createDynamicOrRuntimeViewportError
// :230-242, createDynamicOrRuntimeMetadataError :249-261).

export function createRuntimeMetadataError(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered runtime data in \`generateMetadata()\`.\n\n` +
      `This route's metadata is blocked, but the rest of its content can be prerendered. \`cookies()\`, \`headers()\`, \`params\`, or \`searchParams\` accessed in \`generateMetadata()\` cause it to run dynamically.\n\n` +
      `Ways to fix this:\n` +
      `  - [static] Use a static metadata export instead of \`generateMetadata()\`\n` +
      `  - [dynamic] Render a marker component that calls \`await connection()\` inside \`<Suspense>\` on the page\n\n` +
      `Learn more: https://nextjs.org/docs/messages/blocking-prerender-metadata-runtime`,
  );
}

export function createDynamicMetadataError(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered uncached data in \`generateMetadata()\`.\n\n` +
      `This route's metadata is blocked, but the rest of its content can be prerendered. \`fetch(...)\` or \`connection()\` accessed in \`generateMetadata()\` cause it to run dynamically.\n\n` +
      `Ways to fix this:\n` +
      `  - [cache] Cache the metadata with \`"use cache"\` in \`generateMetadata()\` (does not apply to \`connection()\`)\n` +
      `  - [dynamic] Render a marker component that calls \`await connection()\` inside \`<Suspense>\` on the page\n\n` +
      `Learn more: https://nextjs.org/docs/messages/blocking-prerender-metadata-dynamic`,
  );
}

export function createRuntimeViewportError(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered runtime data in \`generateViewport()\`.\n\n` +
      `\`cookies()\`, \`headers()\`, \`params\`, or \`searchParams\` in \`generateViewport()\` prevents the page from being prerendered, leading to a slower user experience.\n\n` +
      `Ways to fix this:\n` +
      `  - [static] Use a static viewport export instead of \`generateViewport()\`\n` +
      `  - [block] Set \`export const instant = false\` to allow a blocking route\n\n` +
      `Learn more: https://nextjs.org/docs/messages/blocking-prerender-viewport-runtime`,
  );
}

export function createDynamicViewportError(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered uncached data in \`generateViewport()\`.\n\n` +
      `\`fetch(...)\` or \`connection()\` in \`generateViewport()\` prevents the page from being prerendered, leading to a slower user experience.\n\n` +
      `Ways to fix this:\n` +
      `  - [cache] Cache the viewport data with \`"use cache"\` in \`generateViewport()\` (does not apply to \`connection()\`)\n` +
      `  - [block] Set \`export const instant = false\` to allow a blocking route\n\n` +
      `Learn more: https://nextjs.org/docs/messages/blocking-prerender-viewport-dynamic`,
  );
}

/** For a viewport hole whose cause isn't known, as the build reports one. */
export function createDynamicOrRuntimeViewportError(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered uncached or runtime data in \`generateViewport()\`.\n\n` +
      `This prevents the page from being prerendered, leading to a slower user experience. Unlike metadata, viewport cannot be streamed behind \`<Suspense>\` because it affects the initial page load.\n\n` +
      `Ways to fix this:\n` +
      `  - [static] Use a static viewport export instead of \`generateViewport()\`\n` +
      `  - [cache] For uncached data (\`fetch\`, database calls): cache the viewport with \`"use cache"\` in \`generateViewport()\` (does not apply to \`connection()\`)\n` +
      `  - [block] Set \`export const instant = false\` to allow a blocking route\n\n` +
      `Learn more: https://nextjs.org/docs/messages/blocking-prerender-viewport-runtime`,
  );
}

/** For a metadata hole whose cause isn't known, as the build reports one. */
export function createDynamicOrRuntimeMetadataError(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered uncached or runtime data in \`generateMetadata()\`.\n\n` +
      `This route's metadata is blocked, but the rest of its content can be prerendered.\n\n` +
      `Ways to fix this:\n` +
      `  - [static] Use a static metadata export instead of \`generateMetadata()\`\n` +
      `  - [cache] Cache the metadata with \`"use cache"\` in \`generateMetadata()\` (does not apply to \`connection()\`)\n` +
      `  - [dynamic] Render a marker component that calls \`await connection()\` inside \`<Suspense>\` on the page\n\n` +
      `Learn more: https://nextjs.org/docs/messages/blocking-prerender-metadata-runtime`,
  );
}

// ── Routes that must be fully static (`ensureStatic = "navigation"`) ─────────
// Ported verbatim from Next.js: blocking-route-messages.ts:263-348. The
// non-prerenderable body error lives in server/app-ensure-static.ts.

export function createRuntimeBodyErrorInStaticRoute(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered runtime data on a route that must be fully static.\n\n` +
      `This route is configured to be fully static, but runtime data from \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or a short-lived cache requires rendering at request time.\n\n` +
      `Ways to fix this:\n` +
      `  - [remove] Remove the data access\n` +
      `  - [client] Read the data on the client\n\n` +
      `Learn more: https://nextjs.org/docs/messages/static-route-runtime`,
  );
}

export function createDynamicBodyErrorInStaticRoute(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered uncached data on a route that must be fully static.\n\n` +
      `This route is configured to be fully static, but an uncached \`fetch(...)\`, database call, or \`connection()\` requires rendering at request time.\n\n` +
      `Ways to fix this:\n` +
      `  - [cache] Cache the data access with \`"use cache"\` (does not apply to \`connection()\`)\n` +
      `  - [remove] Remove the data access\n` +
      `  - [client] Read the data on the client\n\n` +
      `Learn more: https://nextjs.org/docs/messages/static-route-dynamic`,
  );
}

export function createRuntimeMetadataErrorInStaticRoute(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered runtime data in \`generateMetadata()\` on a route that must be fully static.\n\n` +
      `This route is configured to be fully static, but runtime data from \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or a short-lived cache requires rendering at request time.\n\n` +
      `Ways to fix this:\n` +
      `  - [static] Replace the dynamic data used by \`generateMetadata()\` with static data\n\n` +
      `Learn more: https://nextjs.org/docs/messages/static-metadata-runtime`,
  );
}

export function createDynamicMetadataErrorInStaticRoute(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered uncached data in \`generateMetadata()\` on a route that must be fully static.\n\n` +
      `This route is configured to be fully static, but an uncached \`fetch(...)\`, database call, or \`connection()\` requires rendering at request time.\n\n` +
      `Ways to fix this:\n` +
      `  - [cache] Cache the data used by \`generateMetadata()\` with \`"use cache"\` (does not apply to \`connection()\`)\n` +
      `  - [static] Replace the dynamic data used by \`generateMetadata()\` with static data\n\n` +
      `Learn more: https://nextjs.org/docs/messages/static-metadata-dynamic`,
  );
}

export function createNonPrerenderableMetadataErrorInStaticRoute(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered uncached or runtime data in \`generateMetadata()\` on a route that must be fully static.\n\n` +
      `This route is configured to be fully static, but some data requires rendering at request time.\n\n` +
      `Ways to fix this:\n` +
      `  - [cache] For uncached data: cache the data used by \`generateMetadata()\` with \`"use cache"\` (does not apply to \`connection()\`)\n` +
      `  - [static] Replace the dynamic data used by \`generateMetadata()\` with static data\n\n` +
      `Learn more: https://nextjs.org/docs/messages/static-metadata-dynamic`,
  );
}

export function createRuntimeViewportErrorInStaticRoute(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered runtime data in \`generateViewport()\` on a route that must be fully static.\n\n` +
      `This route is configured to be fully static, but runtime data from \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or a short-lived cache requires rendering at request time.\n\n` +
      `Ways to fix this:\n` +
      `  - [static] Replace the dynamic data used by \`generateViewport()\` with static data\n\n` +
      `Learn more: https://nextjs.org/docs/messages/static-viewport-runtime`,
  );
}

export function createDynamicViewportErrorInStaticRoute(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered uncached data in \`generateViewport()\` on a route that must be fully static.\n\n` +
      `This route is configured to be fully static, but an uncached \`fetch(...)\`, database call, or \`connection()\` requires rendering at request time.\n\n` +
      `Ways to fix this:\n` +
      `  - [cache] Cache the data used by \`generateViewport()\` with \`"use cache"\` (does not apply to \`connection()\`)\n` +
      `  - [static] Replace the dynamic data used by \`generateViewport()\` with static data\n\n` +
      `Learn more: https://nextjs.org/docs/messages/static-viewport-dynamic`,
  );
}

export function createNonPrerenderableViewportErrorInStaticRoute(route: string): Error {
  return new Error(
    `Route "${route}": Next.js encountered uncached or runtime data in \`generateViewport()\` on a route that must be fully static.\n\n` +
      `This route is configured to be fully static, but some data requires rendering at request time.\n\n` +
      `Ways to fix this:\n` +
      `  - [cache] For uncached data: cache the data used by \`generateViewport()\` with \`"use cache"\` (does not apply to \`connection()\`)\n` +
      `  - [static] Replace the dynamic data used by \`generateViewport()\` with static data\n\n` +
      `Learn more: https://nextjs.org/docs/messages/static-viewport-dynamic`,
  );
}

import { isEdgeApiRuntime } from "./edge-api-runtime.js";

/**
 * A page's data methods are combined in a way Next.js refuses to render. The
 * page fails the same way on every render, so a prerender of it fails the
 * build, as `next build` does.
 */
export class PagesStaticPathsUsageError extends Error {}

type PagesStaticPathsUsageModule = {
  default?: unknown;
  getServerSideProps?: unknown;
  getStaticPaths?: unknown;
  getStaticProps?: unknown;
};

/**
 * Reject the `getStaticPaths` combinations Next.js refuses to render: on a
 * page without dynamic segments, without `getStaticProps`, or missing from a
 * dynamic `getStaticProps` page. Runs before `getStaticPaths` is called.
 *
 * Ported from Next.js: `packages/next/src/server/render.tsx`
 * (`renderToHTMLImpl`, the checks after `SERVER_PROPS_SSG_CONFLICT`).
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/render.tsx
 */
export function assertPagesStaticPathsUsage(
  pageModule: { getStaticPaths?: unknown; getStaticProps?: unknown },
  pathname: string,
  pageIsDynamic: boolean,
): void {
  const getStaticPaths = pageModule.getStaticPaths;
  const isSSG = !!pageModule.getStaticProps;

  if (getStaticPaths && !pageIsDynamic) {
    throw new PagesStaticPathsUsageError(
      `getStaticPaths is only allowed for dynamic SSG pages and was found on '${pathname}'.` +
        `\nRead more: https://nextjs.org/docs/messages/non-dynamic-getstaticpaths-usage`,
    );
  }

  if (!!getStaticPaths && !isSSG) {
    throw new PagesStaticPathsUsageError(
      `getStaticPaths was added without a getStaticProps in ${pathname}. Without getStaticProps, getStaticPaths does nothing`,
    );
  }

  if (isSSG && pageIsDynamic && !getStaticPaths) {
    throw new PagesStaticPathsUsageError(
      `getStaticPaths is required for dynamic SSG pages and is missing for '${pathname}'.` +
        `\nRead more: https://nextjs.org/docs/messages/invalid-getstaticpaths-value`,
    );
  }
}

/**
 * Whether a request's render runs `assertPagesStaticPathsUsage`.
 *
 * Next.js's edge SSR template passes neither `getStaticProps` nor
 * `getStaticPaths` to the render (build/templates/edge-ssr.ts, `invokeRender`),
 * so an edge page never throws these errors on request. `next build` still
 * rejects an edge page with `getStaticProps` (build/utils.ts `isPageStatic`),
 * so the build prerender runs the check for one, and its render fails the
 * build.
 */
export function rendersPagesStaticPathsUsageCheck(
  pageModule: { getStaticProps?: unknown },
  isEdgeRuntime: boolean,
  isBuildTimePrerendering: boolean,
): boolean {
  if (!isEdgeRuntime) return true;
  return isBuildTimePrerendering && !!pageModule.getStaticProps;
}

/**
 * Whether the usage error `assertPagesStaticPathsUsage` throws for a page
 * fails `next build`.
 *
 * With `getStaticProps`, every one of them is also an `isPageStatic` error
 * (build/utils.ts), on every runtime. Without it, the error only comes from
 * the render, so it fails the build only for a page `next build` prerenders:
 * off the edge runtime, with no `getServerSideProps` and no `getInitialProps`
 * of its own or of a custom `_app` (build/index.ts `staticPages`). Next.js
 * renders the others only on request, where they throw.
 */
export function pagesStaticPathsUsageFailsBuild(
  pageModule: PagesStaticPathsUsageModule,
  appComponent: unknown,
  isEdgeRuntime: boolean,
): boolean {
  // The build's own predicates, which test exports for truthiness
  // (build/utils.ts `isPageStatic`: `hasStaticProps = !!getStaticProps`,
  // `!!getServerSideProps`, `!!Comp?.getInitialProps`; `hasCustomGetInitialProps`
  // compares a custom `_app`'s `getInitialProps` with `origGetInitialProps`).
  if (pageModule.getStaticProps) return true;
  if (isEdgeRuntime || pageModule.getServerSideProps) return false;
  const page = pageModule.default as { getInitialProps?: unknown } | null | undefined;
  if (page?.getInitialProps) return false;
  const app = appComponent as { getInitialProps?: unknown; origGetInitialProps?: unknown } | null;
  return !app || app.getInitialProps === app.origGetInitialProps;
}

/**
 * Whether any other error a page's render throws fails `next build`: the build
 * prerenders the page, or rejects it anyway.
 *
 * Next.js never prerenders an edge runtime page, even with `getStaticProps`:
 * it clears `isStatic` and `hasStaticProps` for a Pages edge route before it
 * fills `ssgPages` (build/index.ts, the `isEdgeRuntime(pageRuntime)` branch).
 * Right after, it throws for a `/404` or static status page (`/500`) with both
 * cleared, so one fails the build whatever its render does: an edge one, or
 * one with `getInitialProps` or `getServerSideProps` of its own and no
 * `getStaticProps` (build/utils.ts `isPageStatic`: `isStatic` only without all
 * three). A static status page that a custom `_app`'s `getInitialProps` keeps
 * out of `staticPages` is neither rejected nor prerendered.
 * This only judges a render that throws: the build doesn't render a
 * `getServerSideProps` page, and doesn't yet reject a status page that renders
 * without an error, as `next build` does.
 * A usage error `next build` rejects goes by `pagesStaticPathsUsageFailsBuild`.
 */
export function pagesRenderErrorFailsBuild(
  pageModule: PagesStaticPathsUsageModule,
  appComponent: unknown,
  isEdgeRuntime: boolean,
  routePattern: string,
): boolean {
  if (routePattern === "/404" || routePattern === "/500") {
    if (isEdgeRuntime) return true;
    const page = pageModule.default as { getInitialProps?: unknown } | null | undefined;
    if (!pageModule.getStaticProps && (pageModule.getServerSideProps || page?.getInitialProps)) {
      return true;
    }
  }
  if (isEdgeRuntime) return false;
  return pagesStaticPathsUsageFailsBuild(pageModule, appComponent, false);
}

// The page's `runtime` (or `config.runtime`) export. Read here rather than
// through `pages-styled-jsx.ts`, which imports React: the prod server imports
// this module before it sets NODE_ENV, and React must not load before that.
function isEdgeRuntimePageModule(pageModule: PagesStaticPathsUsageModule): boolean {
  const page = pageModule as { runtime?: unknown; config?: { runtime?: unknown } };
  const runtime = page.runtime ?? page.config?.runtime;
  return typeof runtime === "string" && isEdgeApiRuntime(runtime);
}

/**
 * Call a page's `getStaticPaths` export. Next.js treats any truthy export as
 * present and then calls it: `next build` (build/utils.ts `isPageStatic`:
 * `hasStaticPaths = !!getStaticPaths`) and `next dev` (base-server.ts:
 * `components.getStaticPaths || isAppPath`, then server/dev/static-paths-worker.ts)
 * both pass it to build/static-paths/pages.ts `buildPagesStaticPaths`, so an
 * export that isn't a function throws a TypeError, which fails the build or
 * the request.
 */
export function callPagesStaticPaths<T = unknown>(
  getStaticPaths: unknown,
  context: { locales: string[]; defaultLocale: string },
): T | Promise<T> {
  if (typeof getStaticPaths !== "function") {
    throw new TypeError("getStaticPaths is not a function");
  }
  return getStaticPaths(context);
}

/**
 * The `getStaticPaths` checks `next build` runs on a `getStaticProps` page
 * while it collects page data, before any render, on every runtime. They
 * throw before render.tsx's checks would, with their own wording.
 *
 * Ported from Next.js: `packages/next/src/build/utils.ts` (`isPageStatic`, the
 * checks after `SERVER_PROPS_SSG_CONFLICT`).
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/build/utils.ts
 */
function assertPagesStaticPathsBuildUsage(
  pageModule: PagesStaticPathsUsageModule,
  page: string,
  pageIsDynamic: boolean,
): void {
  const hasStaticProps = !!pageModule.getStaticProps;
  const hasStaticPaths = !!pageModule.getStaticPaths;

  if (hasStaticProps && hasStaticPaths && !pageIsDynamic) {
    throw new PagesStaticPathsUsageError(
      `getStaticPaths can only be used with dynamic pages, not '${page}'.` +
        `\nLearn more: https://nextjs.org/docs/routing/dynamic-routes`,
    );
  }

  if (hasStaticProps && pageIsDynamic && !hasStaticPaths) {
    throw new PagesStaticPathsUsageError(
      `getStaticPaths is required for dynamic SSG pages and is missing for '${page}'.` +
        `\nRead more: https://nextjs.org/docs/messages/invalid-getstaticpaths-value`,
    );
  }
}

/**
 * Check a page before the prerender calls its `getStaticPaths`. Throws the
 * usage error when it fails `next build`, and returns false when Next.js
 * builds the page but never calls its `getStaticPaths`. Never returns true for
 * a page without dynamic segments that has `getStaticPaths`.
 */
export function shouldCallPagesStaticPathsForBuild(
  pageModule: PagesStaticPathsUsageModule,
  appComponent: unknown,
  pathname: string,
  pageIsDynamic: boolean,
): boolean {
  // Always fails the build: these checks only fire for a getStaticProps page.
  assertPagesStaticPathsBuildUsage(pageModule, pathname, pageIsDynamic);
  try {
    assertPagesStaticPathsUsage(pageModule, pathname, pageIsDynamic);
  } catch (error) {
    if (
      error instanceof PagesStaticPathsUsageError &&
      !pagesStaticPathsUsageFailsBuild(
        pageModule,
        appComponent,
        isEdgeRuntimePageModule(pageModule),
      )
    ) {
      return false;
    }
    throw error;
  }
  return true;
}

import { getRuntimePagesDataKind } from "./pages-route-data-kind.js";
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
  // Any truthy export, as in the assertion and `next build`
  // (build/utils.ts `hasStaticProps = !!getStaticProps`).
  if (pageModule.getStaticProps) return true;
  type DataKindArgs = Parameters<typeof getRuntimePagesDataKind>;
  const dataKind = getRuntimePagesDataKind(
    pageModule as DataKindArgs[0],
    (appComponent ?? null) as DataKindArgs[1],
  );
  return dataKind === "none" && !isEdgeRuntime;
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
 * Check a page before the prerender calls its `getStaticPaths`. Throws the
 * usage error when it fails `next build`, and returns false when Next.js
 * builds the page but never calls its `getStaticPaths`.
 */
export function shouldCallPagesStaticPathsForBuild(
  pageModule: PagesStaticPathsUsageModule,
  appComponent: unknown,
  pathname: string,
  pageIsDynamic: boolean,
): boolean {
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

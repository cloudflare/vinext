/**
 * A page's data methods are combined in a way Next.js refuses to render. The
 * page fails the same way on every render, so a prerender of it fails the
 * build, as `next build` does.
 */
export class PagesStaticPathsUsageError extends Error {}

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

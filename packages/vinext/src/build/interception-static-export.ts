import type { AppRoute } from "../routing/app-router.js";

/**
 * Reject an App Router static export whose routes intercept. Next.js turns
 * every interception route into a `beforeFiles` rewrite, which a static export
 * can't serve, and `next build` fails on it with this message.
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/export/index.ts
 */
export function assertNoStaticExportInterceptionRoutes(routes: readonly AppRoute[]): void {
  const hasInterceptionRoutes = routes.some(
    (route) =>
      route.siblingIntercepts.length > 0 ||
      route.parallelSlots.some((slot) => slot.interceptingRoutes.length > 0),
  );

  if (hasInterceptionRoutes) {
    throw new Error(
      "Intercepting routes are not supported with static export.\nRead more: https://nextjs.org/docs/app/building-your-application/deploying/static-exports#unsupported-features",
    );
  }
}

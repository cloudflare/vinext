import { ROOT_LAYOUT_BOUNDARY_NAME } from "./app-root-layout-boundary.js";

// Host tags React treats as the body when they sit directly in <html>.
const bodyAndImplicitTags =
  "body|div|main|section|article|aside|header|footer|nav|form|p|span|h1|h2|h3|h4|h5|h6";

/**
 * A `<Suspense>` between a prerender hole and the root layout boundary, with
 * no body or implicit body element between them: the user wrapped the
 * document body in Suspense, which opts the route into an empty static shell.
 *
 * Ported verbatim from Next.js:
 * packages/next/src/server/app-render/dynamic-rendering-validation.ts:88-107
 * (`hasSuspenseBeforeRootLayoutWithoutBodyOrImplicitBodyRegex`).
 */
const hasSuspenseBeforeRootLayoutWithoutBodyOrImplicitBodyRegex = new RegExp(
  `\\n\\s+at Suspense \\(<anonymous>\\)(?:(?!\\n\\s+at (?:${bodyAndImplicitTags}) \\(<anonymous>\\))[\\s\\S])*?\\n\\s+at ${ROOT_LAYOUT_BOUNDARY_NAME} \\([^\\n]*\\)`,
);

/**
 * Whether the component stack of a hole a prerender aborted shows a Suspense
 * above the body, as Next.js's `trackDynamicHoleInStaticShell` and
 * `trackAllowedDynamicAccess` set `hasSuspenseAboveBody`
 * (dynamic-rendering-validation.ts:172-183, :312-322, :747-757).
 */
export function isSuspenseAboveBodyHole(componentStack: string): boolean {
  return hasSuspenseBeforeRootLayoutWithoutBodyOrImplicitBodyRegex.test(componentStack);
}

/** Next.js's `hasSuspenseRegex` (dynamic-rendering-validation.ts:87). */
const hasSuspenseRegex = /\n\s+at Suspense \(<anonymous>\)/;

/**
 * Whether a hole a prerender aborted has a Suspense above it, so its fallback
 * keeps the shell, as Next.js's `trackDynamicHoleInStaticShell` lets it pass
 * (dynamic-rendering-validation.ts:758-762). A hole without one blocks the
 * route: its stack is what dev's shell validation reports
 * (server/app-page-dev-shell-validation.ts).
 */
export function isSuspenseBoundedHole(componentStack: string): boolean {
  return hasSuspenseRegex.test(componentStack);
}

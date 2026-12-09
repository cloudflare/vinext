import type { ReactNode } from "react";

/**
 * Marks the top of the route tree, above the root layout, so a prerender can
 * read from a hole's component stack whether the user put a `<Suspense>`
 * above the document body (see app-suspense-above-body.ts).
 *
 * Ported from Next.js: packages/next/src/lib/framework/boundary-constants.tsx:4
 * and boundary-components.tsx:23-51, rendered around the route tree by
 * client/components/app-router.tsx:504-507.
 */
export const ROOT_LAYOUT_BOUNDARY_NAME = "__next_root_layout_boundary__";

// A component stack names a function by its runtime name. Like Next.js, the
// function is a property of an object keyed by the name and read back with a
// computed key, so the bundler can neither inline nor rename it.
const NameSpace = {
  [ROOT_LAYOUT_BOUNDARY_NAME]: function ({ children }: { children: ReactNode }): ReactNode {
    return children;
  },
};

export const RootLayoutBoundary =
  NameSpace[ROOT_LAYOUT_BOUNDARY_NAME.slice(0) as typeof ROOT_LAYOUT_BOUNDARY_NAME];

"use client";

import type { ReactNode } from "react";
import {
  METADATA_BOUNDARY_NAME,
  OUTLET_BOUNDARY_NAME,
  VIEWPORT_BOUNDARY_NAME,
} from "./internal/framework-boundary-names.js";

/**
 * Marks the route's metadata, viewport and metadata outlet in the tree, so a
 * prerender can read from a hole's component stack where the hole is: in
 * `generateMetadata()`, in `generateViewport()`, or in the outlet that only
 * waits for them. Shell validation reports the first two with their own
 * messages instead of as a hole in the page body, and ignores the outlet
 * (server/app-page-dev-shell-validation.ts).
 *
 * They are Client Components because a hole's component stack comes from the
 * HTML render, which sees a Server Component's frames only in dev.
 *
 * Ported from Next.js: packages/next/src/lib/framework/boundary-components.tsx:10-51.
 */
type BoundaryProps = { children?: ReactNode };

// A component stack names a function by its runtime name. Like Next.js, each
// function is a property of an object keyed by the name and read back with a
// computed key, so the bundler can neither inline nor rename it.
const NameSpace = {
  [METADATA_BOUNDARY_NAME]: function ({ children }: BoundaryProps): ReactNode {
    return children;
  },
  [VIEWPORT_BOUNDARY_NAME]: function ({ children }: BoundaryProps): ReactNode {
    return children;
  },
  [OUTLET_BOUNDARY_NAME]: function ({ children }: BoundaryProps): ReactNode {
    return children;
  },
};

export const MetadataBoundary =
  NameSpace[METADATA_BOUNDARY_NAME.slice(0) as typeof METADATA_BOUNDARY_NAME];

export const ViewportBoundary =
  NameSpace[VIEWPORT_BOUNDARY_NAME.slice(0) as typeof VIEWPORT_BOUNDARY_NAME];

export const OutletBoundary =
  NameSpace[OUTLET_BOUNDARY_NAME.slice(0) as typeof OUTLET_BOUNDARY_NAME];

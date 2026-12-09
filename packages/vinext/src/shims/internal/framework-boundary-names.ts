/**
 * The names of the framework's marker components (shims/framework-boundaries.tsx),
 * which shell validation reads in a hole's component stack. Kept out of that
 * "use client" module, whose exports are client references on the server.
 *
 * Ported from Next.js: packages/next/src/lib/framework/boundary-constants.tsx:1-3.
 */
export const METADATA_BOUNDARY_NAME = "__next_metadata_boundary__";
export const VIEWPORT_BOUNDARY_NAME = "__next_viewport_boundary__";
export const OUTLET_BOUNDARY_NAME = "__next_outlet_boundary__";

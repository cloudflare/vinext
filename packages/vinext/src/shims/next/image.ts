/**
 * Public `next/image` (packages/next/image.js → dist/shared/lib/image-external).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/image`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 */

export { default, getImageProps } from "../image.js";

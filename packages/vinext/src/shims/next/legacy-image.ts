/**
 * Public `next/legacy/image` (packages/next/legacy/image.js → dist/client/legacy/image).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/legacy-image`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 */

export { default } from "../legacy-image.js";

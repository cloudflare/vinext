/**
 * Public `next/app` (packages/next/app.js → dist/pages/_app).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/app`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 */

export { default } from "../app.js";

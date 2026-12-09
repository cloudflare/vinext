/**
 * Public `next/head` (packages/next/head.js → dist/shared/lib/head).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/head`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 */

export { default, defaultHead } from "../head.js";

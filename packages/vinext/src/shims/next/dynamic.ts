/**
 * Public `next/dynamic` (packages/next/dynamic.js → dist/shared/lib/dynamic).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/dynamic`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 */

export { default, noSSR } from "../dynamic.js";

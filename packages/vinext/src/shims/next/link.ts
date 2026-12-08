/**
 * Public `next/link` (packages/next/link.js → dist/client/link).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/link`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 */

export { default, useLinkStatus } from "../link.js";

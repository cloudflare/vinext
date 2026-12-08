/**
 * Public `next/error` (packages/next/error.js → dist/pages/_error, plus `catchError`).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/error`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 */

export { default, catchError } from "../error.js";

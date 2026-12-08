/**
 * Public `next/script` (packages/next/script.js → dist/client/script).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/script`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 */

export { default, handleClientScriptLoad, initScriptLoader } from "../script.js";

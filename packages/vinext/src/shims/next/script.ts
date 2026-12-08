/**
 * Public `next/script` (packages/next/script.js → dist/client/script).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/script`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 */

// The shim is a client module, so the facade is one too: a Server Component's
// bare `next/*` import then reaches the client boundary directly, and
// @vitejs/plugin-rsc references it by that specifier.
"use client";

export { default, handleClientScriptLoad, initScriptLoader } from "../script.js";
